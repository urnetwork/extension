// From Connect until the connect's own proxy is set (owner 2026-12-18: "just
// keep using the old proxy url until a new one is created. the old one will
// just fail").
//
// A connect that has to ask the operator's api before it has a proxy of its
// own (bridge/background.ts connectInternal: a location picked while
// disconnected, a saved client to replace, the server's word on a saved client
// the health check gave up on) sets the saved client's proxy before the first
// call, when the browser is not connected and the saved client is this
// network's (utils/proxy-manager.ts standIn). The connect's proxy replaces it;
// a connect that fails takes it off, so the browser has its own settings
// again, as after a Disconnect. It is no connection: no SESSION_CHANGED, no
// health count or failed mark, no device-rpc, no saved connect intent, and the
// popup and the session report none. With no saved client of this network
// (the first connect after install, another network's record) nothing is set
// until the new client's proxy comes back.
//
// Earlier on 2026-12-18 a placeholder proxy held the requests instead
// (Chromium https 127.0.0.1:2, Firefox an answer that waited). The tests that
// fail on that source: every one that expects the saved client's proxy, or the
// browser's own settings, at the first api call, where it set the placeholder.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBridgeHarness,
	makeJwt,
	NETWORK_ID,
	OTHER_NETWORK_ID,
	RENEW_ALARM,
	type BridgeHarness,
	type FakePort,
} from "./bridge/harness";
import { SYSTEM_PROXY, type PrivacySettingMock } from "./chrome-mock";
import type { ConnectLocation } from "../src/utils/sdk-types";
import type { BridgeSessionRecord } from "../src/bridge/session";

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });

const clientId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const instanceId = (n: number) => `aaaaaaaa-bbbb-cccc-dddd-${n.toString(16).padStart(12, "0")}`;

function provisioned(n: number) {
	return {
		by_client_jwt: makeJwt({ client_id: clientId(n) }),
		proxy_config_result: {
			auth_token: `SIGNED${n}`,
			instance_id: instanceId(n),
			proxy_host: "proxy.example.ur",
			https_proxy_port: 8443,
			api_base_url: "https://api.proxy.example.ur:8444",
		},
	};
}

// a saved client, as a connect saves it
function recordOf(n: number, extra: Partial<BridgeSessionRecord> = {}): BridgeSessionRecord {
	return {
		clientId: clientId(n),
		instanceId: instanceId(n),
		signedProxyId: `SIGNED${n}`,
		proxyHost: "proxy.example.ur",
		httpsProxyPort: 8443,
		apiBaseUrl: "https://api.proxy.example.ur:8444",
		locationId: null,
		locationKey: "best_available",
		networkId: NETWORK_ID,
		...extra,
	};
}

const ELSEWHERE = { name: "Elsewhere", connect_location_id: { location_id: "location-2" } } as unknown as ConnectLocation;

// Chromium: a client's proxy setting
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
const USER_URLS = ["https://example.com/", "http://example.com/plain", "wss://chat.example.com/socket", "not a url"];

const proxyAnswer = (n: number) => [
	{ type: "https", host: `SIGNED${n}.proxy.example.ur`, port: 8443, failoverTimeout: 5 },
	null,
];

type ApiName = "authNetworkClient" | "removeNetworkClient" | "activeProxyClientIds";

// what the extension shows and does at one api call of the connect
type Seen = {
	call: ApiName;
	// Chromium: the proxy setting in effect; Firefox: the listener's answer to a page's request
	proxy: unknown;
	webRtc: unknown;
	prediction: unknown;
	// getActualProxyState
	connected: boolean;
	// the session the pages and the popup read
	session: boolean;
	// the popup's view of the proxy
	view: unknown;
	// the saved connect intent
	intent: unknown;
	// a health check run then, as a proxy error starts one, while no
	// connection is reported: with a probe that fails and one failure enough
	// to give up, one that probed would count it and mark the client failed
	health: string;
	failures: unknown;
	report: unknown;
	failedClient: unknown;
	// the page's device-rpc to the saved client's hosted device
	deviceRpc: string;
	// SESSION_CHANGED broadcasts so far, and alarms set so far
	broadcasts: unknown[];
	alarms: string[];
};

describe("from Connect, the saved client's proxy until the connect's own replaces it", () => {
	let h: BridgeHarness;
	let proxyManager: typeof import("../src/utils/proxy-manager").proxyManager;
	let health: typeof import("../src/utils/proxy-health");
	let deviceRpc: typeof import("../src/bridge/device-rpc");
	let webRtc: PrivacySettingMock;
	let prediction: PrivacySettingMock;
	let app: FakePort;

	beforeEach(async () => {
		h = await createBridgeHarness();
		// the same module registry as the bridge the harness loaded
		({ proxyManager } = await import("../src/utils/proxy-manager"));
		health = await import("../src/utils/proxy-health");
		deviceRpc = await import("../src/bridge/device-rpc");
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

	function sessionBroadcasts(): Array<{ reason: unknown; connected: unknown }> {
		return app.events
			.filter((event) => event.event === "SESSION_CHANGED")
			.map((event) => {
				const payload = event.payload as { reason?: unknown; session?: { connected?: unknown } };
				return { reason: payload.reason, connected: payload.session?.connected };
			});
	}

	// Records, at every api call the bridge makes, what the extension shows and
	// does then; each call still answers as the test set it up to. `proxyNow`
	// reads the proxy as the browser at hand has it.
	function watchApi(proxyNow: () => unknown): Seen[] {
		const seen: Seen[] = [];
		const record = h.chrome.getStored("bridge_session") as BridgeSessionRecord | undefined;
		for (const call of ["authNetworkClient", "removeNetworkClient", "activeProxyClientIds"] as const) {
			const fn = h.api[call];
			const answer = fn.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined;
			fn.mockImplementation(async (...args: unknown[]) => {
				const proxy = proxyNow();
				const connected = (await proxyManager.getActualProxyState()).enabled;
				const session = (await h.bridge.sessionForPopup()).connected;
				const view = await h.bridge.proxyViewForPopup();
				// connected, a check would probe the proxy: run only while none is reported
				const outcome = connected
					? "connected"
					: await health.requestHealthCheck("proxy_error", {
							...health.defaultProxyHealthSettings(),
							failuresBeforeUnreachable: 1,
							failureSpacingMs: 0,
							probeTimeoutMs: 50,
						});
				const rpc = await deviceRpc
					.resolveLiveDeviceRpcSession(record?.instanceId ?? "none")
					.then(
						() => "attached",
						(err: Error) => err.message,
					);
				seen.push({
					call,
					proxy,
					webRtc: webRtc.value(),
					prediction: prediction.value(),
					connected,
					session,
					view,
					intent: h.chrome.getStored("proxy_enabled"),
					health: outcome,
					failures: h.chrome.getStored("proxy_health_failures"),
					report: h.chrome.getStored("proxy_health_report"),
					failedClient: h.chrome.getStored("proxy_failed_client_id"),
					deviceRpc: rpc,
					broadcasts: sessionBroadcasts(),
					alarms: h.chrome.alarmCreateCalls.map((alarm) => alarm.name),
				});
				return answer?.(...args);
			});
		}
		return seen;
	}

	// what applying the saved client's proxy must not do: count as a connect
	function expectNoConnection(seen: Seen, failedClient: unknown = undefined): void {
		expect(seen).toMatchObject({
			connected: false,
			session: false,
			view: { enabled: false, intent: false },
			intent: false,
			health: "idle",
			failures: undefined,
			report: undefined,
			failedClient,
			broadcasts: [],
		});
		// a page's device-rpc to the saved client's hosted device is refused
		expect(seen.deviceRpc).not.toBe("attached");
		expect(seen.alarms).not.toContain(RENEW_ALARM);
		expect(seen.alarms).toEqual([]);
	}

	// connected once at the best available location, then disconnected: the
	// saved client is clientId(1)'s, the browser has its own settings
	async function connectThenDisconnect(): Promise<void> {
		expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
		await h.bridge.disconnectFromPopup();
		expect(h.chrome.getStored("proxy_enabled")).toBe(false);
	}

	// a page attached from here on, and the calls counted from here on
	function watchFromHere(): void {
		app = h.connect();
		h.chrome.resetCalls();
		for (const fn of Object.values(h.api)) fn.mockClear();
	}

	describe("Chromium", () => {
		it("the first connect after install sets nothing until the api answers: the browser keeps its own settings, no placeholder", async () => {
			watchFromHere();
			const seen = watchApi(() => h.chrome.proxyValue());

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(seen).toHaveLength(1);
			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: SYSTEM_PROXY, webRtc: "default" });
			expect(setHosts(h)).toEqual(["SIGNED1.proxy.example.ur"]);
			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(1));
			expect(sessionBroadcasts()).toEqual([{ reason: "connect", connected: true }]);
		});

		// each connect from disconnected that asks the api, and its calls
		const ASKS: Array<{
			name: string;
			arrange: (h: BridgeHarness) => void;
			location?: ConnectLocation;
			// each call, and the client whose proxy was set at it
			calls: Array<[ApiName, number]>;
			after: number;
			failedClient?: string;
		}> = [
			{
				name: "a location picked while disconnected",
				arrange: () => {},
				location: ELSEWHERE,
				calls: [
					["authNetworkClient", 1],
					["removeNetworkClient", 2],
				],
				after: 2,
			},
			{
				name: "a saved client to replace (replaceOnConnect)",
				arrange: (h) =>
					h.chrome.seedStorage({
						bridge_session: { ...(h.chrome.getStored("bridge_session") as object), replaceOnConnect: true },
					}),
				calls: [
					["authNetworkClient", 1],
					["removeNetworkClient", 2],
				],
				after: 2,
			},
			{
				name: "a saved client the health check gave up on, which the server removed",
				arrange: (h) => {
					h.chrome.seedStorage({ proxy_failed_client_id: clientId(1) });
					h.api.activeProxyClientIds.mockImplementation(async () => new Set(["someone-else"]));
				},
				calls: [
					["activeProxyClientIds", 1],
					["authNetworkClient", 1],
					["removeNetworkClient", 2],
				],
				after: 2,
				failedClient: clientId(1),
			},
			{
				name: "a saved client the health check gave up on, which the server still has",
				arrange: (h) => {
					h.chrome.seedStorage({ proxy_failed_client_id: clientId(1) });
					h.api.activeProxyClientIds.mockImplementation(async () => new Set([clientId(1)]));
				},
				calls: [["activeProxyClientIds", 1]],
				after: 1,
				failedClient: clientId(1),
			},
			{
				name: "a location picked while disconnected, at the cap: the refused call, the give-back and the second call",
				arrange: (h) => {
					let calls = 0;
					h.api.authNetworkClient.mockImplementation(async () =>
						++calls === 1
							? { proxy_config_result: null, error: { message: "at the cap", client_limit_exceeded: true } }
							: provisioned(2),
					);
				},
				location: ELSEWHERE,
				calls: [
					["authNetworkClient", 1],
					["removeNetworkClient", 1],
					["authNetworkClient", 1],
				],
				after: 2,
			},
		];

		for (const ask of ASKS) {
			it(`${ask.name}: the saved client's proxy is set before the first api call, counts as no connection, and the connect's proxy replaces it`, async () => {
				await connectThenDisconnect();
				ask.arrange(h);
				watchFromHere();
				const standIn = vi.spyOn(proxyManager, "standIn");
				const seen = watchApi(() => h.chrome.proxyValue());

				expect((await h.bridge.connectFromPopup(ask.location)).ok).toBe(true);

				expect(standIn).toHaveBeenCalledTimes(1);
				expect(seen.map((s) => [s.call, hostOf(s.proxy)])).toEqual(
					ask.calls.map(([call, n]) => [call, `SIGNED${n}.proxy.example.ur`]),
				);
				// every call before the connect's own proxy went out with the saved
				// client's set, the bypass list and WebRTC with it, as no connection
				for (const [i, s] of seen.entries()) {
					if (ask.calls[i][1] !== 1) continue;
					expect(s.proxy, s.call).toMatchObject(proxyOf(1));
					expect(s.webRtc, s.call).toBe("disable_non_proxied_udp");
					expectNoConnection(s, ask.failedClient);
				}
				// the first call: the page's device-rpc is refused for want of a connection
				expect(seen[0].deviceRpc).toBe("standard proxy session is not active");
				const bypassList = (seen[0].proxy as { rules: { bypassList: string[] } }).rules.bypassList;
				expect(bypassList).toEqual(expect.arrayContaining(["api.bringyour.com", "<local>", "api.proxy.example.ur"]));

				// the connect's proxy replaced it, never released to the browser's own settings meanwhile
				expect(h.chrome.proxyValue()).toMatchObject(proxyOf(ask.after));
				expect(setHosts(h)).toEqual(["SIGNED1.proxy.example.ur", `SIGNED${ask.after}.proxy.example.ur`]);
				expect(setHosts(h)).not.toContain("127.0.0.1");
				expect(h.chrome.proxySettingsClearCalls).toHaveLength(0);
				expect(h.chrome.getStored("proxy_stand_in")).toBeUndefined();
				// the one connect is the one broadcast, once its proxy is set
				expect(sessionBroadcasts()).toEqual([{ reason: "connect", connected: true }]);
				expect((await h.bridge.sessionForPopup()).connected).toBe(true);
				expect(h.chrome.getStored("proxy_enabled")).toBe(true);
				expect(await deviceRpc.resolveLiveDeviceRpcSession(instanceId(ask.after))).toMatchObject({
					instanceId: instanceId(ask.after),
				});
			});
		}

		it("another network's saved client is never set: the browser keeps its own settings until the new client's proxy", async () => {
			h.chrome.seedStorage({ bridge_session: recordOf(9, { networkId: OTHER_NETWORK_ID }), proxy_client_id: clientId(9) });
			watchFromHere();
			const standIn = vi.spyOn(proxyManager, "standIn");
			const seen = watchApi(() => h.chrome.proxyValue());

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(standIn).not.toHaveBeenCalled();
			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: SYSTEM_PROXY, webRtc: "default" });
			expect(setHosts(h)).toEqual(["SIGNED1.proxy.example.ur"]);
			expect(setHosts(h)).not.toContain("SIGNED9.proxy.example.ur");
		});

		it("a saved client of no recorded network (an older record) is the stored identity's: set", async () => {
			h.chrome.seedStorage({ bridge_session: recordOf(9, { networkId: undefined, locationKey: undefined }) });
			watchFromHere();
			const seen = watchApi(() => h.chrome.proxyValue());

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: proxyOf(9) });
			expect(setHosts(h)).toEqual(["SIGNED9.proxy.example.ur", "SIGNED1.proxy.example.ur"]);
		});

		it("the saved client, with no question for the server, is applied at once as before: no api call", async () => {
			await connectThenDisconnect();
			watchFromHere();
			const standIn = vi.spyOn(proxyManager, "standIn");
			const seen = watchApi(() => h.chrome.proxyValue());

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(standIn).not.toHaveBeenCalled();
			expect(seen).toHaveLength(0);
			expect(setHosts(h)).toEqual(["SIGNED1.proxy.example.ur"]);
			expect(sessionBroadcasts()).toEqual([{ reason: "connect", connected: true }]);
		});

		it("a location change while connected: its proxy carries the requests until the new one replaces it, as before", async () => {
			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
			watchFromHere();
			const standIn = vi.spyOn(proxyManager, "standIn");
			const seen = watchApi(() => h.chrome.proxyValue());

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			expect(standIn).not.toHaveBeenCalled();
			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: proxyOf(1), connected: true, session: true });
			expect(setHosts(h)).toEqual(["SIGNED2.proxy.example.ur"]);
			expect(h.chrome.proxySettingsClearCalls).toHaveLength(0);
		});

		it("a failed location change while connected leaves the proxy set, as before", async () => {
			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
			h.api.authNetworkClient.mockImplementation(async () => ({
				proxy_config_result: null,
				error: { message: "upgrade", upgrade_required: true },
			}));
			watchFromHere();

			expect(await h.bridge.connectFromPopup(ELSEWHERE)).toMatchObject({ ok: false, code: "upgrade_required" });

			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(1));
			expect(h.chrome.proxySettingsSetCalls).toHaveLength(0);
			expect(h.chrome.proxySettingsClearCalls).toHaveLength(0);
			expect(webRtc.value()).toBe("disable_non_proxied_udp");
			expect(h.chrome.getStored("proxy_enabled")).toBe(true);
		});

		// each way a connect from disconnected fails once the saved client's proxy is set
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
						...provisioned(2),
						proxy_config_result: { ...provisioned(2).proxy_config_result, instance_id: undefined },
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
				name: "at the cap, the client given back and the second call refused",
				arrange: (h) =>
					h.api.authNetworkClient.mockImplementation(async () => ({
						proxy_config_result: null,
						error: { message: "at the cap", client_limit_exceeded: true },
					})),
				outcome: "refused",
				code: "client_limit",
			},
			{
				name: "the browser does not take the new proxy",
				arrange: (h) => {
					const settings = h.chrome.chrome.proxy.settings as unknown as {
						set: (details: { value: unknown }, callback?: () => void) => void;
					};
					const set = settings.set;
					settings.set = (details, callback) => {
						if (hostOf(details.value) === "SIGNED1.proxy.example.ur") {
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
						return provisioned(2);
					}),
				outcome: "thrown",
				code: "proxy_other_extension",
			},
		];

		for (const failure of FAILURES) {
			it(`a connect from disconnected that fails takes the saved client's proxy off: the browser has its own settings again (${failure.name})`, async () => {
				await connectThenDisconnect();
				failure.arrange(h);
				watchFromHere();
				const seen = watchApi(() => h.chrome.proxyValue());

				const connect = h.bridge.connectFromPopup(ELSEWHERE);
				if (failure.outcome === "refused") {
					expect(await connect).toMatchObject({ ok: false, code: failure.code });
				} else {
					vi.spyOn(console, "error").mockImplementation(() => {});
					await expect(connect).rejects.toMatchObject(failure.code ? { code: failure.code } : {});
				}

				expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: proxyOf(1) });
				expectNoConnection(seen[0]);
				// nothing of the extension's own stays: not the saved client's proxy,
				// nor under another extension's value
				expect(h.chrome.ownProxyValue()).toBeNull();
				h.chrome.setPriorityExtensionProxy(null);
				expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
				expect(webRtc.ownValue()).toBeNull();
				expect(webRtc.value()).toBe("default");
				expect(h.chrome.getStored("proxy_stand_in")).toBeUndefined();
				// the saved connect intent is as it was: none
				expect(h.chrome.getStored("proxy_enabled")).toBe(false);
				expect(h.chrome.getStored("proxy_config")).toBeNull();
				// nothing reports a connection, or a wait for a provider
				expect((await h.bridge.sessionForPopup()).connected).toBe(false);
				expect(await h.bridge.proxyViewForPopup()).toMatchObject({ enabled: false, control: "available", intent: false });
				expect(sessionBroadcasts().filter((b) => b.reason === "connect")).toEqual([]);
				expect(sessionBroadcasts().every((b) => b.connected === false)).toBe(true);
				expect(h.chrome.getStored("proxy_health_report")).toBeUndefined();
				expect(h.chrome.getStored("proxy_failed_client_id")).toBeUndefined();
			});
		}

		it("another extension holding the setting refuses the connect before anything is set", async () => {
			await connectThenDisconnect();
			h.chrome.setPriorityExtensionProxy(OTHER_PROXY);
			watchFromHere();
			const standIn = vi.spyOn(proxyManager, "standIn");

			expect(await h.bridge.connectFromPopup(ELSEWHERE)).toMatchObject({ ok: false, code: "proxy_other_extension" });

			expect(standIn).not.toHaveBeenCalled();
			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
			expect(h.chrome.proxySettingsSetCalls).toHaveLength(0);
			expect(h.chrome.ownProxyValue()).toBeNull();
		});

		it("a saved client's proxy the browser does not take fails the connect before any api call, and leaves nothing set", async () => {
			await connectThenDisconnect();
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

			h.api.authNetworkClient.mockClear();

			await expect(h.bridge.connectFromPopup(ELSEWHERE)).rejects.toThrow("refused");

			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(webRtc.ownValue()).toBeNull();
			expect(h.chrome.getStored("proxy_stand_in")).toBeUndefined();
		});

		it("a background that starts while its connect has the saved client's proxy set leaves it to the connect", async () => {
			await connectThenDisconnect();
			const atStart: unknown[] = [];
			h.api.authNetworkClient.mockImplementation(async () => {
				await proxyManager.restoreState();
				atStart.push(h.chrome.proxyValue());
				return provisioned(2);
			});

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			expect(atStart[0]).toMatchObject(proxyOf(1));
			expect(h.chrome.proxyValue()).toMatchObject(proxyOf(2));
		});

		it("the saved client's proxy a stopped background left mid-connect is no connection, and is released at the next start", async () => {
			const config = { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" };
			// Chromium keeps the host lowercased
			h.chrome.setProxyValue({
				mode: "fixed_servers",
				rules: { singleProxy: { scheme: "https", host: "signed1.proxy.example.ur", port: 8443 }, bypassList: [] },
			});
			webRtc.setOwnValue("disable_non_proxied_udp");
			h.chrome.seedStorage({
				bridge_session: recordOf(1),
				proxy_client_id: clientId(1),
				proxy_enabled: false,
				proxy_config: null,
				proxy_stand_in: config,
			});

			// before the start's restore: no connection, nothing to check
			expect((await proxyManager.getActualProxyState()).enabled).toBe(false);
			expect((await h.bridge.sessionForPopup()).connected).toBe(false);
			expect(await health.performHealthCheck({ ...health.defaultProxyHealthSettings(), failuresBeforeUnreachable: 1 })).toBe("idle");

			await proxyManager.restoreState();

			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(webRtc.ownValue()).toBeNull();
			expect(h.chrome.getStored("proxy_stand_in")).toBeUndefined();
			expect(h.chrome.getStored("proxy_failed_client_id")).toBeUndefined();
		});

		it("a disconnect ends a stand-in record too", async () => {
			h.chrome.seedStorage({ proxy_stand_in: { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" } });

			await h.bridge.disconnectFromPopup();

			expect(h.chrome.getStored("proxy_stand_in")).toBeUndefined();
		});
	});

	describe("Firefox", () => {
		let listeners: Listener[];

		beforeEach(async () => {
			listeners = installFirefoxProxyApi();
			// the background's start: the listener at its top level, then the
			// saved connection read
			proxyManager.registerFirefoxListener();
			await proxyManager.restoreState();
		});

		// the listener's answer to each of a user's requests, as given
		const answers = () => USER_URLS.map((url) => listeners[0]({ url }));
		const firstAnswer = () => listeners[0]({ url: USER_URLS[0] });

		it("the first connect after install sets nothing until the api answers: requests take the browser's own route, none waits", async () => {
			watchFromHere();
			const seen = watchApi(answers);

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(seen).toHaveLength(1);
			// undefined: the browser's own settings, answered at once
			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: USER_URLS.map(() => undefined) });
			expect(answers()).toEqual(USER_URLS.map(() => proxyAnswer(1)));
		});

		it("a location picked while disconnected: the saved client's proxy answers from before the first api call, as no connection, and the new one replaces it", async () => {
			await connectThenDisconnect();
			watchFromHere();
			const seen = watchApi(answers);

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			// answered at once with the saved client's proxy, never a wait, and
			// WebRTC and DNS prefetch held with it
			expect(seen.map((s) => s.call)).toEqual(["authNetworkClient", "removeNetworkClient"]);
			expect(seen[0]).toMatchObject({
				proxy: USER_URLS.map(() => proxyAnswer(1)),
				webRtc: "proxy_only",
				prediction: false,
			});
			expectNoConnection(seen[0]);
			expect(seen[0].deviceRpc).toBe("standard proxy session is not active");
			expect(answers()).toEqual(USER_URLS.map(() => proxyAnswer(2)));
			expect(h.chrome.getStored("proxy_enabled")).toBe(true);
			expect(sessionBroadcasts()).toEqual([{ reason: "connect", connected: true }]);
			expect(h.chrome.proxySettingsSetCalls).toHaveLength(0);
		});

		it("a saved client the health check gave up on: the server is asked with the saved client's proxy set", async () => {
			await connectThenDisconnect();
			h.chrome.seedStorage({ proxy_failed_client_id: clientId(1) });
			h.api.activeProxyClientIds.mockImplementation(async () => new Set(["someone-else"]));
			watchFromHere();
			const seen = watchApi(firstAnswer);

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(seen.map((s) => [s.call, s.proxy])).toEqual([
				["activeProxyClientIds", proxyAnswer(1)],
				["authNetworkClient", proxyAnswer(1)],
				["removeNetworkClient", proxyAnswer(2)],
			]);
			expectNoConnection(seen[0], clientId(1));
			expect(answers()).toEqual(USER_URLS.map(() => proxyAnswer(2)));
		});

		it("another network's saved client is never set", async () => {
			h.chrome.seedStorage({ bridge_session: recordOf(9, { networkId: OTHER_NETWORK_ID }) });
			watchFromHere();
			const seen = watchApi(firstAnswer);

			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: undefined });
			expect(answers()).toEqual(USER_URLS.map(() => proxyAnswer(1)));
		});

		for (const thrown of [false, true]) {
			it(`a connect from disconnected that fails takes the saved client's proxy off: the browser's own settings again (${thrown ? "the call throws" : "the server refuses"})`, async () => {
				await connectThenDisconnect();
				h.api.authNetworkClient.mockImplementation(async () => {
					if (thrown) throw new Error("no answer");
					return { proxy_config_result: null, error: { message: "upgrade", upgrade_required: true } };
				});
				watchFromHere();
				const seen = watchApi(firstAnswer);

				const connect = h.bridge.connectFromPopup(ELSEWHERE);
				if (thrown) {
					await expect(connect).rejects.toThrow("no answer");
				} else {
					expect(await connect).toMatchObject({ ok: false, code: "upgrade_required" });
				}

				expect(seen[0]).toMatchObject({ call: "authNetworkClient", proxy: proxyAnswer(1) });
				expect(answers()).toEqual(USER_URLS.map(() => undefined));
				expect(webRtc.ownValue()).toBeNull();
				expect(prediction.ownValue()).toBeNull();
				expect(await proxyManager.readControl()).toMatchObject({ control: "available" });
				expect(h.chrome.getStored("proxy_enabled")).toBe(false);
				expect((await h.bridge.sessionForPopup()).connected).toBe(false);
				expect(sessionBroadcasts()).toEqual([]);
			});
		}

		it("a location change while connected: requests go to its proxy until the new one replaces it, as before", async () => {
			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
			const standIn = vi.spyOn(proxyManager, "standIn");
			let during: unknown[] = [];
			h.api.authNetworkClient.mockImplementation(async () => {
				during = answers();
				return provisioned(2);
			});

			expect((await h.bridge.connectFromPopup(ELSEWHERE)).ok).toBe(true);

			expect(standIn).not.toHaveBeenCalled();
			expect(during).toEqual(USER_URLS.map(() => proxyAnswer(1)));
			expect(answers()).toEqual(USER_URLS.map(() => proxyAnswer(2)));
		});
	});
});
