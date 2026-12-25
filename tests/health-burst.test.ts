// Bursts of proxy errors (B4, owner approval 2026-11-11). Every proxy error the
// browser reported started its own health check (background/index.ts
// onProxyError → performHealthCheck), with nothing to merge them: an outage
// fails every page's requests, and each check's own probe through the same
// proxy fails too, so checks piled up and three failures arrived within
// seconds, far sooner than the documented three checks of the one-minute
// schedule, and with the kill switch off the browser left the proxy almost at
// once. Now one check runs at a time (requestHealthCheck), a failure counts
// at most once every failureSpacingMs, and a proxy error right after a counted
// failure starts no check.
//
// Since the owner rule of 2026-12-16 (connect/CODESTYLE.md, "Connected apps
// hold traffic until a provider is available") no run of failures takes the
// proxy off, kill switch on or off: three failures in a row report the proxy
// "unreachable" (the popup's wait for a provider) where they used to take it
// off ("fell_back"). The timing these tests pin is now when the popup says the
// browser is waiting.
//
// The real background entry point is loaded on the chrome mock, so the proxy
// errors arrive the way the browser delivers them (chrome.proxy.onProxyError).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, type ChromeMock } from "./chrome-mock";
import { makeJwt, NETWORK_ID } from "./bridge/harness";
import { minuteSchedule } from "./health-schedule";

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });
const OUR_PROXY = {
	mode: "fixed_servers",
	rules: { singleProxy: { scheme: "https", host: "SIGNED1.proxy.example.ur", port: 8443 } },
};

// lets every pending storage read and probe settle
const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function connected(mock: ChromeMock) {
	mock.setProxyValue(OUR_PROXY);
	mock.seedSignIn(JWT);
	mock.seedStorage({
		proxy_enabled: true,
		proxy_config: { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" },
		proxy_client_id: "client-1",
	});
}

describe("a burst of proxy errors", () => {
	let mock: ChromeMock;
	let probes: number;

	beforeEach(() => {
		vi.resetModules();
		mock = installChromeMock();
		probes = 0;
		// the background's api calls stay offline; the balance never comes back
		vi.doMock("../src/bridge/api", () => ({
			authNetworkClient: vi.fn(),
			removeNetworkClient: vi.fn(async () => true),
			activeProxyClientIds: vi.fn(async () => null),
			subscriptionBalance: vi.fn(async () => null),
		}));
		// the background's start (restore after 2 s) never runs here
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.doUnmock("../src/bridge/api");
	});

	async function loadBackground() {
		await import("../src/background/index");
		expect(mock.onProxyErrorListeners).toHaveLength(1);
	}

	function proxyError() {
		for (const listener of mock.onProxyErrorListeners) {
			listener({ error: "net::ERR_TUNNEL_CONNECTION_FAILED", details: "", fatal: true });
		}
	}

	it("while a check runs, more proxy errors share it: one probe", async () => {
		connected(mock);
		// the probe hangs, as one through a proxy that does not answer does
		let failProbe: (err: Error) => void = () => {};
		vi.stubGlobal("fetch", () => {
			probes++;
			return new Promise((_resolve, reject) => {
				failProbe = reject;
			});
		});
		await loadBackground();

		for (let i = 0; i < 20; i++) proxyError();
		await settle();
		expect(probes).toBe(1);

		failProbe(new Error("timed out"));
		await settle();
		expect(mock.getStored("proxy_health_failures")).toBe(1);
	});

	it("errors that keep coming after a failed check count once, and the proxy stays set", async () => {
		connected(mock);
		vi.stubGlobal("fetch", async () => {
			probes++;
			throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED");
		});
		await loadBackground();

		// each page's request fails in turn, and so does each probe
		for (let i = 0; i < 6; i++) {
			proxyError();
			await settle();
		}

		expect(probes).toBe(1);
		expect(mock.getStored("proxy_health_failures")).toBe(1);
		// counted once: three failures would have reported the proxy unreachable
		expect(mock.proxyValue()).toEqual(OUR_PROXY);
		expect(mock.getStored("proxy_health_report")).toBeUndefined();
	});
});

describe("requestHealthCheck", () => {
	let mock: ChromeMock;
	let health: typeof import("../src/utils/proxy-health");

	beforeEach(async () => {
		vi.resetModules();
		mock = installChromeMock();
		vi.doMock("../src/bridge/api", () => ({
			authNetworkClient: vi.fn(),
			removeNetworkClient: vi.fn(async () => true),
			activeProxyClientIds: vi.fn(async () => null),
			subscriptionBalance: vi.fn(async () => null),
		}));
		health = await import("../src/utils/proxy-health");
		connected(mock);
	});

	afterEach(() => {
		vi.doUnmock("../src/bridge/api");
	});

	it("keeps the schedule's timing: three failures take three checks a minute apart", async () => {
		let probes = 0;
		vi.stubGlobal("fetch", async () => {
			probes++;
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		const settings = health.defaultProxyHealthSettings();
		const request = (trigger: "scheduled" | "proxy_error") =>
			health.requestHealthCheck(trigger, settings, schedule.now);

		expect(await request("proxy_error")).toBe("failing");
		// the rest of the burst, over the next 40 seconds
		for (let s = 0; s < 40; s += 5) {
			schedule.advance(5_000);
			expect(await request("proxy_error")).toBe("skipped");
		}
		expect(probes).toBe(1);

		// the schedule's checks count, a minute apart
		schedule.advance(20_000);
		expect(await request("scheduled")).toBe("failing");
		schedule.advance(60_000);
		expect(await health.requestHealthCheck("scheduled", settings, schedule.now)).toBe("unreachable");
		expect(probes).toBe(3);
		// the proxy stays set (until 2026-12-16 the kill switch, off, took it off)
		expect(mock.proxyValue()).toEqual(OUR_PROXY);
	});

	it("a scheduled check right after a counted failure probes but does not count again", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		const settings = health.defaultProxyHealthSettings();

		expect(await health.requestHealthCheck("proxy_error", settings, schedule.now)).toBe("failing");
		schedule.advance(10_000);
		expect(await health.requestHealthCheck("scheduled", settings, schedule.now)).toBe("failing");
		expect(mock.getStored("proxy_health_failures")).toBe(1);
	});

	it("a passing check starts the spacing afresh", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		const settings = health.defaultProxyHealthSettings();
		expect(await health.requestHealthCheck("proxy_error", settings, schedule.now)).toBe("failing");

		vi.stubGlobal("fetch", async () => ({ ok: true }));
		schedule.advance(60_000);
		expect(await health.requestHealthCheck("scheduled", settings, schedule.now)).toBe("healthy");
		expect(mock.getStored("proxy_health_failed_at")).toBeUndefined();

		// the next proxy error checks at once again
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		schedule.advance(1_000);
		expect(await health.requestHealthCheck("proxy_error", settings, schedule.now)).toBe("failing");
	});

	// No check runs while the computer sleeps or the browser is closed. Two
	// failures before that and one right after, as the network came back up, took
	// the proxy off: the browser went direct hours after it last failed. (Now
	// they would only report it unreachable early; the proxy stays set.)
	it("failures from before the computer slept are not in a row with the next", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		expect(await schedule.check()).toBe("failing");
		expect(await schedule.check()).toBe("failing");
		expect(mock.getStored("proxy_health_failures")).toBe(2);

		schedule.advance(8 * 60 * 60 * 1000);
		expect(await schedule.check()).toBe("failing");
		expect(mock.getStored("proxy_health_failures")).toBe(1);
		expect(mock.proxyValue()).toEqual(OUR_PROXY);
		expect(mock.getStored("proxy_health_report")).toBeUndefined();

		// an outage that goes on takes its three checks from here
		expect(await schedule.check()).toBe("failing");
		expect(await schedule.check()).toBe("unreachable");
		expect(mock.proxyValue()).toEqual(OUR_PROXY);
	});

	it("a late alarm does not break a run of failures", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		expect(await schedule.check()).toBe("failing");
		// one check missed
		schedule.advance(60_000);
		expect(await schedule.check()).toBe("failing");
		schedule.advance(60_000);
		expect(await schedule.check()).toBe("unreachable");
	});

	// The count and the proxy errors' spacing were held until the clock had caught
	// up, and the popup said Connected over a proxy that did not answer.
	it("a clock set back does not hold the count", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		expect(await schedule.check()).toBe("failing");
		schedule.advance(-60 * 60 * 1000);
		expect(await health.requestHealthCheck("proxy_error", health.defaultProxyHealthSettings(), schedule.now)).toBe(
			"failing",
		);
		expect(mock.getStored("proxy_health_failures")).toBe(2);
		expect(await schedule.check()).toBe("unreachable");
	});
});
