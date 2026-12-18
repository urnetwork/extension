// The connect's hold (owner 2026-12-18, "Fix all closable"; connect/CODESTYLE.md
// "Connected apps hold traffic until a provider is available": capture starts
// at Connect, not at the first working provider).
//
// A connect that needs a new client asks the operator's api for it before
// there is a proxy to set (bridge/background.ts connectInternal): the first
// connect, another network, a location picked while disconnected, a saved
// client the server removed. Until 2026-12-18 the browser's requests went by
// its own settings for those one to three calls, about 0.2 to 2 s, though the
// user had pressed Connect. The root-cause tests are the first of each
// browser's: at the first api call the browser's proxy setting was still its
// own (Chromium), and the listener answered a page's request with undefined,
// the browser's own route (Firefox).
//
// Now a hold goes in before the first call (utils/proxy-manager.ts hold), with
// the bypass list, so the api calls themselves go out by the browser's own
// route; the proxy replaces it. A failed connect takes it off, so the browser
// goes back to its own settings, as after a Disconnect, and the requests a
// Firefox hold kept waiting are refused. The saved-client path, which asks the
// api nothing, sets no hold, and a connected browser keeps its proxy until the
// new one replaces it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeHarness, makeJwt, NETWORK_ID, type BridgeHarness } from "./bridge/harness";
import { SYSTEM_PROXY, type PrivacySettingMock } from "./chrome-mock";
import type { ConnectLocation } from "../src/utils/sdk-types";

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });

const clientId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

function provisioned(n: number) {
	return {
		by_client_jwt: makeJwt({ client_id: clientId(n) }),
		proxy_config_result: {
			auth_token: `SIGNED${n}`,
			instance_id: `aaaaaaaa-bbbb-cccc-dddd-${n.toString(16).padStart(12, "0")}`,
			proxy_host: "proxy.example.ur",
			https_proxy_port: 8443,
			api_base_url: "https://api.proxy.example.ur:8444",
		},
	};
}

const ELSEWHERE = { name: "Elsewhere", connect_location_id: { location_id: "location-2" } } as unknown as ConnectLocation;

// Chromium: the hold's setting, and a proxy's
const HOLD = { mode: "fixed_servers", rules: { singleProxy: { scheme: "https", host: "127.0.0.1", port: 2 } } };
const proxyOf = (n: number) => ({
	mode: "fixed_servers",
	rules: { singleProxy: { scheme: "https", host: `SIGNED${n}.proxy.example.ur`, port: 8443 } },
});
const OTHER_PROXY = { mode: "fixed_servers", rules: { singleProxy: { scheme: "http", host: "other.example", port: 3128 } } };

// a proxy setting's host, or its mode without one
function hostOf(value: unknown): string {
	const setting = value as { mode: string; rules?: { singleProxy?: { host?: string } } };
	return setting.rules?.singleProxy?.host ?? setting.mode;
}

// the proxy host of each chrome.proxy.settings.set, in order
function setHosts(h: BridgeHarness): string[] {
	return h.chrome.proxySettingsSetCalls.map((call) => hostOf((call as { value: unknown }).value));
}

type ApiName = "authNetworkClient" | "removeNetworkClient" | "activeProxyClientIds";

// what the browser had in effect when an api call went out
type Seen = { call: ApiName; proxy: unknown; webRtc: unknown; connected: boolean; health: string | null };

// Records, at every api call the bridge makes, the proxy and WebRTC setting
// in effect, whether the extension reports a connection, and, while it
// reports none, what a health check comes to then (one while connected would
// probe the proxy); each call still answers as the test set it up to.
function watchApi(
	h: BridgeHarness,
	proxyManager: typeof import("../src/utils/proxy-manager").proxyManager,
	health: typeof import("../src/utils/proxy-health"),
): Seen[] {
	const seen: Seen[] = [];
	for (const call of ["authNetworkClient", "removeNetworkClient", "activeProxyClientIds"] as const) {
		const fn = h.api[call];
		const answer = fn.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined;
		fn.mockImplementation(async (...args: unknown[]) => {
			const proxy = h.chrome.proxyValue();
			const webRtc = h.chrome.privacy.webRTCIPHandlingPolicy.value();
			const connected = (await proxyManager.getActualProxyState()).enabled;
			seen.push({ call, proxy, webRtc, connected, health: connected ? null : await health.performHealthCheck() });
			return answer?.(...args);
		});
	}
	return seen;
}

// Firefox's request-level proxy API, with the listeners it holds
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

// what a user's pages ask for: none of it is on the bypass list
const USER_URLS = [
	"https://example.com/",
	"http://example.com/plain",
	"wss://chat.example.com/socket",
	"https://93.184.216.34/ip-literal",
	"https://api-v4.bringyour.com/my-ip-info",
	"not a url",
];

// the operator's api and the local network: the browser's own route while held
const BYPASS_URLS = [
	"https://api.bringyour.com/network/auth-client",
	"http://localhost:5173/",
	"http://127.0.0.1:9000/",
	"http://printer.local/",
];

// the connected proxy's own device-rpc host: known only once its proxy is
const DEVICE_RPC_URL = "wss://api.proxy.example.ur:8444/device-rpc";

const proxyAnswer = (n: number) => [
	{ type: "https", host: `SIGNED${n}.proxy.example.ur`, port: 8443, failoverTimeout: 5 },
	null,
];
// a request that waited for a hold no proxy replaced: refused on the device
const REFUSED = [{ type: "https", host: "127.0.0.1", port: 2 }, null];

// lets the listeners' Promises settle
const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe("a connect holds the browser's requests from Connect until its proxy is set", () => {
	let h: BridgeHarness;
	let proxyManager: typeof import("../src/utils/proxy-manager").proxyManager;
	let health: typeof import("../src/utils/proxy-health");
	let webRtc: PrivacySettingMock;
	let prediction: PrivacySettingMock;

	beforeEach(async () => {
		h = await createBridgeHarness();
		// the same module registry as the bridge the harness loaded
		({ proxyManager } = await import("../src/utils/proxy-manager"));
		health = await import("../src/utils/proxy-health");
		webRtc = h.chrome.privacy.webRTCIPHandlingPolicy;
		prediction = h.chrome.privacy.networkPredictionEnabled;
		h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
		let next = 1;
		h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
	});

	afterEach(() => {
		delete (globalThis as { browser?: unknown }).browser;
		vi.restoreAllMocks();
	});

	describe("Chromium", () => {
		it("a first connect: the hold is the browser's setting at the first api call, which goes by the bypass list, and the proxy replaces it", async () => {
			const seen = watchApi(h, proxyManager, health);

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(seen).toHaveLength(1);
			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: HOLD, webRtc: "disable_non_proxied_udp" });
			// the api, the local network and the hold's own address go by the browser's own route
			const bypassList = (seen[0].proxy as { rules: { bypassList: string[] } }).rules.bypassList;
			expect(bypassList).toEqual(expect.arrayContaining(["api.bringyour.com", "<local>", "localhost", "127.0.0.1"]));
			// the hold is no connection: nothing reports one, and a health check counts nothing
			expect(seen[0]).toMatchObject({ connected: false, health: "idle" });
			expect(h.chrome.getStored("proxy_health_failures")).toBeUndefined();

			// the proxy replaced the hold, which was never released to the browser's own settings
			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(1));
			expect(setHosts(h)).toEqual(["127.0.0.1", "SIGNED1.proxy.example.ur"]);
			expect(h.chrome.proxySettingsClearCalls).toHaveLength(0);
			expect(webRtc.value()).toBe("disable_non_proxied_udp");
			expect(webRtc.clearCalls).toHaveLength(0);
			expect((await h.bridge.sessionForPopup()).connected).toBe(true);
		});

		it("a location picked while disconnected, at the cap: the refused call, the give-back and the second call are all held", async () => {
			await h.bridge.connectFromPopup(undefined);
			await h.bridge.disconnectFromPopup();
			h.chrome.resetCalls();
			let calls = 0;
			h.api.authNetworkClient.mockImplementation(async () =>
				++calls === 1
					? { proxy_config_result: null, error: { message: "at the cap", client_limit_exceeded: true } }
					: provisioned(2),
			);
			const seen = watchApi(h, proxyManager, health);

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			expect(seen.map((s) => [s.call, hostOf(s.proxy)])).toEqual([
				["authNetworkClient", "127.0.0.1"],
				["removeNetworkClient", "127.0.0.1"],
				["authNetworkClient", "127.0.0.1"],
			]);
			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(2));
			expect(setHosts(h)).toEqual(["127.0.0.1", "SIGNED2.proxy.example.ur"]);
			expect(h.chrome.proxySettingsClearCalls).toHaveLength(0);
		});

		for (const kept of [false, true]) {
			it(`a saved client the health check found unreachable: the server is asked under the hold (${kept ? "it has it" : "it removed it"})`, async () => {
				await h.bridge.connectFromPopup(undefined);
				await h.bridge.disconnectFromPopup();
				h.chrome.seedStorage({ proxy_failed_client_id: clientId(1) });
				h.api.activeProxyClientIds.mockImplementation(async () => new Set(kept ? [clientId(1)] : ["someone-else"]));
				h.chrome.resetCalls();
				const seen = watchApi(h, proxyManager, health);

				expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

				// the client it replaced is removed once the new proxy is set
				expect(seen.map((s) => [s.call, hostOf(s.proxy)])).toEqual(
					kept
						? [["activeProxyClientIds", "127.0.0.1"]]
						: [
								["activeProxyClientIds", "127.0.0.1"],
								["authNetworkClient", "127.0.0.1"],
								["removeNetworkClient", "SIGNED2.proxy.example.ur"],
							],
				);
				const proxy = kept ? 1 : 2;
				expect(h.chrome.proxyValue()).toMatchObject(proxyOf(proxy));
				expect(setHosts(h)).toEqual(["127.0.0.1", `SIGNED${proxy}.proxy.example.ur`]);
			});
		}

		it("the saved client, with no question for the server, is applied at once as before: no api call, no hold", async () => {
			await h.bridge.connectFromPopup(undefined);
			await h.bridge.disconnectFromPopup();
			h.chrome.resetCalls();
			const hold = vi.spyOn(proxyManager, "hold");
			const seen = watchApi(h, proxyManager, health);

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(hold).not.toHaveBeenCalled();
			expect(seen).toHaveLength(0);
			expect(setHosts(h)).toEqual(["SIGNED1.proxy.example.ur"]);
			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(1));
		});

		it("a location change while connected: the old proxy carries the requests until the new one replaces it, no hold", async () => {
			await h.bridge.connectFromPopup(undefined);
			h.chrome.resetCalls();
			const seen = watchApi(h, proxyManager, health);

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: proxyOf(1), connected: true });
			expect(setHosts(h)).toEqual(["SIGNED2.proxy.example.ur"]);
			expect(h.chrome.proxySettingsClearCalls).toHaveLength(0);
		});

		it("a failed location change while connected leaves the proxy set, as before", async () => {
			await h.bridge.connectFromPopup(undefined);
			h.api.authNetworkClient.mockImplementation(async () => ({
				proxy_config_result: null,
				error: { message: "upgrade", upgrade_required: true },
			}));
			h.chrome.resetCalls();

			expect(await h.bridge.connectFromPopup(ELSEWHERE)).toMatchObject({ ok: false, code: "upgrade_required" });

			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(1));
			expect(h.chrome.proxySettingsSetCalls).toHaveLength(0);
			expect(h.chrome.proxySettingsClearCalls).toHaveLength(0);
			expect(webRtc.value()).toBe("disable_non_proxied_udp");
		});

		// each way a first connect fails once the hold is in, and what it answers
		const FAILURES: Array<{ name: string; arrange: (h: BridgeHarness) => void; outcome: "refused" | "thrown"; code?: string }> = [
			{
				name: "the server refuses",
				arrange: (h) =>
					h.api.authNetworkClient.mockImplementation(async () => ({
						proxy_config_result: null,
						error: { message: "upgrade", upgrade_required: true },
					})),
				outcome: "refused",
				code: "upgrade_required",
			},
			{
				name: "the answer is incomplete",
				arrange: (h) =>
					h.api.authNetworkClient.mockImplementation(async () => ({
						...provisioned(1),
						proxy_config_result: { ...provisioned(1).proxy_config_result, instance_id: undefined },
					})),
				outcome: "refused",
				code: "incomplete_config",
			},
			{
				name: "the call throws",
				arrange: (h) =>
					h.api.authNetworkClient.mockImplementation(async () => {
						throw new Error("no answer");
					}),
				outcome: "thrown",
			},
			{
				name: "the browser does not take the proxy",
				arrange: (h) => {
					const settings = h.chrome.chrome.proxy.settings as unknown as {
						set: (details: { value: unknown }, callback?: () => void) => void;
					};
					const set = settings.set;
					settings.set = (details, callback) => {
						const host = (details.value as { rules?: { singleProxy?: { host?: string } } }).rules?.singleProxy?.host;
						if (host === "127.0.0.1") {
							set(details, callback);
							return;
						}
						const runtime = h.chrome.chrome.runtime as { lastError?: { message: string } };
						runtime.lastError = { message: "refused" };
						try {
							callback?.();
						} finally {
							runtime.lastError = undefined;
						}
					};
				},
				outcome: "thrown",
			},
			{
				name: "another extension takes the setting meanwhile",
				arrange: (h) =>
					h.api.authNetworkClient.mockImplementation(async () => {
						h.chrome.setPriorityExtensionProxy(OTHER_PROXY);
						return provisioned(1);
					}),
				outcome: "thrown",
				code: "proxy_other_extension",
			},
		];

		for (const failure of FAILURES) {
			it(`a first connect that fails takes the hold off, and the browser has its own settings again: ${failure.name}`, async () => {
				failure.arrange(h);
				const seen = watchApi(h, proxyManager, health);

				const connect = h.bridge.connectFromPopup(undefined);
				if (failure.outcome === "refused") {
					expect(await connect).toMatchObject({ ok: false, code: failure.code });
				} else {
					vi.spyOn(console, "error").mockImplementation(() => {});
					await expect(connect).rejects.toMatchObject(failure.code ? { code: failure.code } : {});
				}

				expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: HOLD });
				// nothing of the extension's own stays: neither the hold, nor under another extension's value
				expect(h.chrome.ownProxyValue()).toBeNull();
				h.chrome.setPriorityExtensionProxy(null);
				expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
				expect(webRtc.ownValue()).toBeNull();
				expect(webRtc.value()).toBe("default");
				// the saved connect intent is as it was: none
				expect(h.chrome.getStored("proxy_enabled")).toBeUndefined();
				expect((await h.bridge.sessionForPopup()).connected).toBe(false);
				expect(await h.bridge.proxyViewForPopup()).toMatchObject({ enabled: false, control: "available" });
			});
		}

		it("a hold the browser does not take fails the connect before any api call: nothing goes out unheld", async () => {
			const settings = h.chrome.chrome.proxy.settings as unknown as {
				set: (details: { value: unknown }, callback?: () => void) => void;
			};
			settings.set = (_details, callback) => {
				const runtime = h.chrome.chrome.runtime as { lastError?: { message: string } };
				runtime.lastError = { message: "refused" };
				try {
					callback?.();
				} finally {
					runtime.lastError = undefined;
				}
			};

			await expect(h.bridge.connectFromPopup(undefined)).rejects.toThrow("refused");

			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(webRtc.ownValue()).toBeNull();
		});

		it("a background that starts while its connect holds leaves the hold to the connect", async () => {
			const atStart: unknown[] = [];
			h.api.authNetworkClient.mockImplementation(async () => {
				await proxyManager.restoreState();
				atStart.push(h.chrome.proxyValue());
				return provisioned(1);
			});

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(atStart[0]).toMatchObject(HOLD);
			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(1));
		});

		it("a hold a stopped background left behind is released at the next start, with no connect saved", async () => {
			h.chrome.setProxyValue({ ...HOLD, rules: { ...HOLD.rules, bypassList: ["api.bringyour.com"] } });
			webRtc.setOwnValue("disable_non_proxied_udp");
			h.chrome.seedStorage({ proxy_enabled: false, proxy_config: null });

			await proxyManager.restoreState();

			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(webRtc.ownValue()).toBeNull();
		});

		it("a hold a stopped background left behind gives way to the saved proxy at the next start, with a connect saved", async () => {
			h.chrome.setProxyValue(HOLD);
			h.chrome.seedStorage({
				proxy_enabled: true,
				proxy_config: { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" },
			});

			await proxyManager.restoreState();

			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(1));
			expect(webRtc.value()).toBe("disable_non_proxied_udp");
		});
	});

	describe("Firefox", () => {
		let listeners: Listener[];

		beforeEach(() => {
			listeners = installFirefoxProxyApi();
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

		// at the connect's first api call: the bypass list answered at once, the
		// user's requests (and the device-rpc host, not yet known) waiting
		type Held = { bypass: unknown[]; waiting: ReturnType<typeof request>[]; webRtc: unknown; prediction: unknown };
		function holdAtFirstCall(answer: () => Promise<unknown>): Held[] {
			const held: Held[] = [];
			h.api.authNetworkClient.mockImplementation(async () => {
				const bypass = BYPASS_URLS.map((url) => listeners[0]({ url }));
				const urls = [...USER_URLS, DEVICE_RPC_URL];
				const waiting = urls.map(request);
				await settle();
				for (const [i, req] of waiting.entries()) expect(req.answered(), `held: ${urls[i]}`).toBe(false);
				held.push({ bypass, waiting, webRtc: webRtc.value(), prediction: prediction.value() });
				return answer();
			});
			return held;
		}

		it("a first connect: requests wait from before the first api call, the api's own are answered at once, and the waiting ones go out with the proxy", async () => {
			const held = holdAtFirstCall(async () => provisioned(1));

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(held).toHaveLength(1);
			// the operator's api and the local network: the browser's own route at once, never held
			expect(held[0].bypass).toEqual(BYPASS_URLS.map(() => undefined));
			// WebRTC and DNS prefetch are held with the requests
			expect(held[0]).toMatchObject({ webRtc: "proxy_only", prediction: false });
			const answers = await Promise.all(held[0].waiting.map((req) => req.answer));
			expect(answers.slice(0, USER_URLS.length)).toEqual(USER_URLS.map(() => proxyAnswer(1)));
			// the device-rpc host, known once the proxy is, takes the browser's own route
			expect(answers.at(-1)).toEqual([{ type: "direct" }]);
			for (const url of USER_URLS) expect(listeners[0]({ url }), url).toEqual(proxyAnswer(1));
			expect(h.chrome.proxySettingsSetCalls).toHaveLength(0);
		});

		const FIREFOX_FAILURES = [
			{
				name: "the server refuses",
				answer: async () => ({ proxy_config_result: null, error: { message: "upgrade", upgrade_required: true } }),
				thrown: false,
			},
			{
				name: "the call throws",
				answer: async () => {
					throw new Error("no answer");
				},
				thrown: true,
			},
		];

		for (const failure of FIREFOX_FAILURES) {
			it(`a first connect that fails refuses the requests that waited, never sends them on the browser's own route, and the next ones take its own settings: ${failure.name}`, async () => {
				const held = holdAtFirstCall(failure.answer);

				const connect = h.bridge.connectFromPopup(undefined);
				if (failure.thrown) {
					await expect(connect).rejects.toThrow("no answer");
				} else {
					expect(await connect).toMatchObject({ ok: false, code: "upgrade_required" });
				}

				const answers = await Promise.all(held[0].waiting.map((req) => req.answer));
				expect(answers).toEqual(held[0].waiting.map(() => REFUSED));
				for (const url of [...USER_URLS, ...BYPASS_URLS]) expect(listeners[0]({ url }), url).toBeUndefined();
				expect(webRtc.ownValue()).toBeNull();
				expect(prediction.ownValue()).toBeNull();
				expect(await proxyManager.readControl()).toMatchObject({ control: "available" });
			});
		}

		it("the saved client, with no question for the server, is applied at once as before: no hold", async () => {
			await h.bridge.connectFromPopup(undefined);
			await h.bridge.disconnectFromPopup();
			const hold = vi.spyOn(proxyManager, "hold");

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(hold).not.toHaveBeenCalled();
			expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
			expect(listeners[0]({ url: "https://example.com/" })).toEqual(proxyAnswer(1));
		});

		it("a location change while connected: requests go to the old proxy until the new one replaces it", async () => {
			await h.bridge.connectFromPopup(undefined);
			const during: unknown[] = [];
			h.api.authNetworkClient.mockImplementation(async () => {
				during.push(listeners[0]({ url: "https://example.com/" }));
				return provisioned(2);
			});

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			expect(during).toEqual([proxyAnswer(1)]);
			expect(listeners[0]({ url: "https://example.com/" })).toEqual(proxyAnswer(2));
		});
	});
});
