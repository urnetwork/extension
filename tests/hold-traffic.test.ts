// Connected apps hold traffic until a provider is available (owner rule
// 2026-12-16, connect/CODESTYLE.md). Once the user presses Connect, nothing the
// browser sends leaves on its ordinary route until a provider answers or the
// user presses Disconnect. For the extension the ordinary route is the
// browser's own connection: "direct" in a Firefox listener's answer, a Firefox
// answer that falls back to the browser's own proxy settings, or the browser's
// proxy setting released on Chromium.
//
// Until that day a kill switch that was off let a Firefox request fail over to
// direct after 5 s (utils/proxy-manager.ts), and let the Chromium health check
// take the proxy off after three failed checks, about two minutes
// (utils/proxy-health.ts). The extension has no kill switch since (owner,
// 2026-12-16); an older version's stored setting is seeded here to show it
// changes nothing. These tests connect, let every probe fail through the
// connect's first check and half an hour of the minute schedule (the
// extension's watchdog), with bursts of proxy errors between, and check that
// the browser never had a way out but the proxy. The operator's services and
// the local network stay outside the proxy (utils/bypass-rules.ts), as before.
//
// Firefox suspends an MV3 background that is idle, and starts it again for an
// event. Only a proxy.onRequest listener registered at the background's top
// level wakes it; one added after the saved connection was read (as until
// 2026-12-16) does not, and requests went by the browser's own settings while
// it slept. The last describe loads the real background entry point, reads no
// storage until the test lets it, and checks that the listener is registered
// before any read answers, holds each request until the saved connection is
// read, and does so again after a suspend and a wake.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeHarness, makeJwt, NETWORK_ID, type BridgeHarness } from "./bridge/harness";
import { installChromeMock, type ChromeMock } from "./chrome-mock";
import { minuteSchedule, type MinuteSchedule } from "./health-schedule";

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });

function provisioned(n: number) {
	return {
		by_client_jwt: makeJwt({ client_id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}` }),
		proxy_config_result: {
			auth_token: `SIGNED${n}`,
			instance_id: `aaaaaaaa-bbbb-cccc-dddd-${n.toString(16).padStart(12, "0")}`,
			proxy_host: "proxy.example.ur",
			https_proxy_port: 8443,
			api_base_url: "https://api.proxy.example.ur:8444",
		},
	};
}

const OUR_PROXY = {
	mode: "fixed_servers",
	rules: { singleProxy: { scheme: "https", host: "SIGNED1.proxy.example.ur", port: 8443 } },
};

// the one proxy, and nothing after it: neither direct nor the browser's own
// proxy settings (Firefox's ProxyChannelFilter fails the last entry over to
// those unless the list ends in null)
const HELD = [{ type: "https", host: "SIGNED1.proxy.example.ur", port: 8443, failoverTimeout: 5 }, null];

// what the user's pages ask for: none of it is on the bypass list
const USER_URLS = [
	"https://example.com/",
	"http://example.com/plain",
	"https://example.com:8443/port",
	"wss://chat.example.com/socket",
	"https://93.184.216.34/ip-literal",
	"https://[2606:2800:220:1:248:1893:25c8:1946]/ipv6-literal",
	// the probe's own host, which goes through the proxy on purpose
	"https://api-v4.bringyour.com/my-ip-info",
	// not a url Firefox would hand over; held all the same
	"not a url",
];

// the operator's services and the local network, outside the proxy in every state
const BYPASS_URLS = [
	"https://api.bringyour.com/network/provider-locations",
	"wss://api.proxy.example.ur:8444/device-rpc",
	"http://localhost:5173/",
	"http://printer.local/",
];

type Answer = Array<{ type: string } | null> | undefined;
type Listener = (details: { url: string }) => Answer | Promise<Answer>;

function installFirefoxProxyApi(): Listener[] {
	const listeners: Listener[] = [];
	(globalThis as { browser?: unknown }).browser = {
		proxy: {
			onRequest: {
				addListener: (listener: Listener) => listeners.push(listener),
				removeListener: (listener: Listener) => {
					const index = listeners.indexOf(listener);
					if (0 <= index) listeners.splice(index, 1);
				},
				hasListener: (listener: Listener) => listeners.includes(listener),
			},
		},
	};
	return listeners;
}

// an older version's stored kill switch, which nothing reads now
const OLD_KILL_SWITCH = [undefined, false, true] as const;
const oldLabel = (value: boolean | undefined) =>
	value === undefined ? "no old kill switch stored" : `an old kill switch stored ${value ? "on" : "off"}`;

describe("a connected browser with no provider sends nothing on its own route", () => {
	let h: BridgeHarness;
	let health: typeof import("../src/utils/proxy-health");
	let schedule: MinuteSchedule;
	const sleep = async (ms: number) => schedule.advance(ms);

	beforeEach(async () => {
		h = await createBridgeHarness();
		// the same module registry as the bridge the harness loaded
		health = await import("../src/utils/proxy-health");
		schedule = minuteSchedule(health);
		h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
		let next = 1;
		h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
		// tests/setup.ts fails every fetch: no provider answers through the proxy
	});

	afterEach(() => {
		delete (globalThis as { browser?: unknown }).browser;
	});

	// The connect, its first check, and half an hour of the schedule with proxy
	// errors between, every probe failing; `each` runs after every step.
	async function outage(each: (step: string) => void, oldKillSwitch: boolean | undefined): Promise<string[]> {
		if (oldKillSwitch !== undefined) h.chrome.seedStorage({ kill_switch_enabled: oldKillSwitch });
		expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
		each("connected");
		const outcomes: string[] = [];
		outcomes.push(await health.checkAfterConnect(health.defaultProxyHealthSettings(), schedule.now, sleep));
		each("after the connect's first check");
		for (let minute = 1; minute <= 30; minute++) {
			outcomes.push(await schedule.check());
			each(`minute ${minute}`);
			// a page's requests fail in turn, each a proxy error
			for (let i = 0; i < 3; i++) {
				schedule.advance(5_000);
				outcomes.push(await health.requestHealthCheck("proxy_error", health.defaultProxyHealthSettings(), schedule.now));
			}
			each(`minute ${minute}, after proxy errors`);
		}
		return outcomes;
	}

	for (const oldKillSwitch of OLD_KILL_SWITCH) {
		it(`Chromium, ${oldLabel(oldKillSwitch)}: the proxy setting stays the extension's, never released, never direct`, async () => {
			const clearsBefore = h.chrome.proxySettingsClearCalls.length;
			const outcomes = await outage((step) => {
				expect(h.chrome.proxyValue(), step).toMatchObject(OUR_PROXY);
				expect(h.chrome.levelOfControl(), step).toBe("controlled_by_this_extension");
				expect(h.chrome.getStored("proxy_enabled"), step).toBe(true);
			}, oldKillSwitch);

			expect(h.chrome.proxySettingsClearCalls).toHaveLength(clearsBefore);
			for (const call of h.chrome.proxySettingsSetCalls) {
				expect((call as { value: { mode: string } }).value.mode).toBe("fixed_servers");
			}
			// the watchdog went on and reported the wait, and never a fallback
			expect(outcomes).toContain("unreachable");
			expect(outcomes).not.toContain("fell_back");
			expect(h.chrome.getStored("proxy_health_report")).toBe("unreachable");
			const reports = h.chrome.runtimeMessages
				.filter((m) => (m as { type?: string }).type === "PROXY_HEALTH")
				.map((m) => (m as { outcome: string }).outcome);
			expect(reports).toContain("unreachable");
			expect(reports).not.toContain("fell_back");
			expect((await h.bridge.sessionForPopup()).connected).toBe(true);

			// only the user's Disconnect gives the browser its own connection back
			await h.bridge.disconnectFromPopup();
			expect(h.chrome.ownProxyValue()).toBeNull();
		});

		it(`Firefox, ${oldLabel(oldKillSwitch)}: every request is answered with the proxy alone`, async () => {
			const listeners = installFirefoxProxyApi();
			const outcomes = await outage((step) => {
				expect(listeners, step).toHaveLength(1);
				for (const url of USER_URLS) expect(listeners[0]({ url }), `${step}: ${url}`).toEqual(HELD);
				for (const url of BYPASS_URLS) expect(listeners[0]({ url }), `${step}: ${url}`).toEqual([{ type: "direct" }]);
			}, oldKillSwitch);

			// Firefox's probe now sees the failures too (it used to read healthy
			// through the per-request fallback with the kill switch off)
			expect(outcomes).toContain("unreachable");
			expect(h.chrome.proxySettingsSetCalls).toHaveLength(0);

			// Disconnect: the listener stays registered and answers with the
			// browser's own settings
			await h.bridge.disconnectFromPopup();
			expect(listeners).toHaveLength(1);
			for (const url of USER_URLS) expect(listeners[0]({ url }), url).toBeUndefined();
		});
	}

	it("Firefox: a listener that went is put back by the next check, and holds", async () => {
		const listeners = installFirefoxProxyApi();
		await h.bridge.connectFromPopup(undefined);
		const { proxyManager } = await import("../src/utils/proxy-manager");
		listeners.splice(0, listeners.length);
		expect(proxyManager.isListenerActive()).toBe(false);

		// the next check restores it, from the saved connect
		expect(await schedule.check()).toBe("idle");

		expect(listeners).toHaveLength(1);
		expect(listeners[0]({ url: "https://example.com/" })).toEqual(HELD);
	});

	it("the connect's first check with no answer keeps the proxy, and so does every check after it", async () => {
		await h.bridge.connectFromPopup(undefined);

		expect(await health.checkAfterConnect(health.defaultProxyHealthSettings(), schedule.now, sleep)).toBe("unanswered");
		expect(h.chrome.proxyValue()).toMatchObject(OUR_PROXY);
		expect(await schedule.check()).toBe("failing");
		expect(await schedule.check()).toBe("unreachable");
		expect(await schedule.check()).toBe("unreachable");
		expect(h.chrome.proxyValue()).toMatchObject(OUR_PROXY);
	});
});

describe("Firefox: a suspended or restarted background holds a connected browser's requests", () => {
	const CONFIG = { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" };
	let mock: ChromeMock;
	let listeners: Listener[];

	// lets pending storage reads, listeners' Promises and startup work settle
	const settle = async () => {
		for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	};

	// Holds every chrome.storage.local.get until the returned release: the
	// background cannot know the saved connection until then.
	function holdStorageReads(): () => void {
		const local = chrome.storage.local as unknown as {
			get: (keys: unknown, callback?: (items: Record<string, unknown>) => void) => unknown;
		};
		const original = local.get;
		let open: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		local.get = (keys, callback) => {
			const answer = gate.then(() => original(keys) as Promise<Record<string, unknown>>);
			if (callback) {
				void answer.then(callback);
				return undefined;
			}
			return answer;
		};
		return () => {
			local.get = original;
			open();
		};
	}

	// Starts the background as Firefox does at install, at a browser start, or
	// to wake a suspended one for an event: a fresh module registry, the real
	// entry point, every storage read held. Returns the release.
	async function startBackground(): Promise<() => void> {
		vi.resetModules();
		const release = holdStorageReads();
		await import("../src/background/index");
		return release;
	}

	// Firefox suspends the background: its module state goes, and its live
	// listener with it. A listener it registered at the top level stays
	// registered as a persistent one and wakes the background for the next
	// request, which startBackground stands for.
	function suspendBackground(): void {
		listeners.splice(0, listeners.length);
	}

	beforeEach(() => {
		vi.resetModules();
		mock = installChromeMock();
		listeners = installFirefoxProxyApi();
		vi.doMock("../src/bridge/api", () => ({
			authNetworkClient: vi.fn(),
			removeNetworkClient: vi.fn(async () => true),
			activeProxyClientIds: vi.fn(async () => null),
			subscriptionBalance: vi.fn(async () => null),
		}));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.doUnmock("../src/bridge/api");
		delete (globalThis as { browser?: unknown }).browser;
	});

	// a request the listener answers, and whether its answer came yet
	function request(url: string): { answer: Promise<Answer>; answered: () => boolean } {
		expect(listeners, `no listener for ${url}`).toHaveLength(1);
		let answered = false;
		const answer = Promise.resolve(listeners[0]({ url })).then((value) => {
			answered = true;
			return value;
		});
		return { answer, answered: () => answered };
	}

	for (const oldKillSwitch of OLD_KILL_SWITCH) {
		it(`connected, ${oldLabel(oldKillSwitch)}: no request goes out until the saved connection is read, at the start and after each wake`, async () => {
			mock.seedStorage({
				by_jwt: JWT,
				proxy_enabled: true,
				proxy_config: CONFIG,
				...(oldKillSwitch === undefined ? {} : { kill_switch_enabled: oldKillSwitch }),
			});

			for (const phase of ["the start", "the first wake", "the second wake"]) {
				const release = await startBackground();
				// registered in the background's first turn, before any storage read
				// answered: a persistent listener, which Firefox wakes the background for
				expect(listeners, phase).toHaveLength(1);

				// requests that arrive while the background starts are held
				const pending = USER_URLS.map(request);
				await settle();
				for (const [i, req] of pending.entries()) expect(req.answered(), `${phase}: ${USER_URLS[i]}`).toBe(false);

				release();
				await settle();
				for (const [i, req] of pending.entries()) expect(await req.answer, `${phase}: ${USER_URLS[i]}`).toEqual(HELD);
				// and once started, every request gets the proxy at once
				for (const url of USER_URLS) expect(listeners[0]({ url }), `${phase}: ${url}`).toEqual(HELD);
				for (const url of BYPASS_URLS) expect(listeners[0]({ url }), `${phase}: ${url}`).toEqual([{ type: "direct" }]);
				// an older version's kill switch setting is gone after the start
				expect(mock.getStored("kill_switch_enabled"), phase).toBeUndefined();

				suspendBackground();
			}
		});
	}

	it("disconnected: once the saved state is read, requests take the browser's own settings", async () => {
		mock.seedStorage({ by_jwt: JWT, proxy_enabled: false, proxy_config: null });

		const release = await startBackground();
		expect(listeners).toHaveLength(1);
		const pending = request("https://example.com/");
		await settle();
		expect(pending.answered()).toBe(false);

		release();
		await settle();
		expect(await pending.answer).toBeUndefined();
		expect(listeners[0]({ url: "https://example.com/" })).toBeUndefined();
	});
});
