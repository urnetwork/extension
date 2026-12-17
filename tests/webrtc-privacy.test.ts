// WebRTC while connected (owner, 2026-12-17: "Submit, add WebRTC fix").
//
// Until then the extension never restricted WebRTC: the manifest had no
// "privacy" permission and nothing set webRTCIPHandlingPolicy. A proxy carries
// the browser's requests, not WebRTC, so while the extension was connected a
// page could open an RTCPeerConnection and read the real IPv4 address and the
// ISP's IPv6 address from its ICE candidates. The root-cause test is the first
// one below: a connect left webRTCIPHandlingPolicy at the browser's "default".
//
// Now, while the extension's proxy is set, WebRTC is held to the proxy
// (utils/privacy-settings.ts): Chromium "disable_non_proxied_udp"; Firefox
// "proxy_only" (its "disable_non_proxied_udp" holds only documents that were
// themselves loaded through a proxy) and DNS prefetch off (Firefox prefetches
// with an extension's proxy set). A disconnect, a sign-out, a refused connect,
// or a start with no proxy of the extension's own set clears the extension's
// value, so the value in effect before applies again. Another extension or
// policy holding the setting leaves the proxy connected, and the popup is told
// what WebRTC is left with.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeHarness, makeJwt, NETWORK_ID, type BridgeHarness } from "./bridge/harness";
import { installChromeMock, POPUP_SENDER, type ChromeMock, type PrivacySettingMock } from "./chrome-mock";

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

const OTHER_PROXY = { mode: "fixed_servers", rules: { singleProxy: { scheme: "http", host: "other.example", port: 3128 } } };

// Firefox: the request-level proxy API that tells the extension it runs there
function installFirefoxProxyApi(): void {
	const listeners: unknown[] = [];
	(globalThis as { browser?: unknown }).browser = {
		proxy: {
			onRequest: {
				addListener: (listener: unknown) => listeners.push(listener),
				removeListener: () => {},
				hasListener: (listener: unknown) => listeners.includes(listener),
			},
		},
	};
}

describe("WebRTC while the extension's proxy is set", () => {
	let h: BridgeHarness;
	let webRtc: PrivacySettingMock;
	let prediction: PrivacySettingMock;
	let privacy: typeof import("../src/utils/privacy-settings");
	let proxyManager: typeof import("../src/utils/proxy-manager").proxyManager;

	beforeEach(async () => {
		h = await createBridgeHarness();
		webRtc = h.chrome.privacy.webRTCIPHandlingPolicy;
		prediction = h.chrome.privacy.networkPredictionEnabled;
		// the same module registry as the bridge the harness loaded
		privacy = await import("../src/utils/privacy-settings");
		({ proxyManager } = await import("../src/utils/proxy-manager"));
		h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
		let next = 1;
		h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
	});

	afterEach(() => {
		delete (globalThis as { browser?: unknown }).browser;
	});

	async function connect(): Promise<void> {
		expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
	}

	describe("Chromium", () => {
		it("a connect holds WebRTC to the proxy: disable_non_proxied_udp, the extension's own value", async () => {
			expect(webRtc.value()).toBe("default");

			await connect();

			expect(h.chrome.levelOfControl()).toBe("controlled_by_this_extension");
			expect(webRtc.value()).toBe("disable_non_proxied_udp");
			expect(webRtc.levelOfControl()).toBe("controlled_by_this_extension");
			expect(webRtc.setCalls.at(-1)).toEqual({ value: "disable_non_proxied_udp", scope: "regular" });
			// Chromium skips the preresolve while a proxy applies: prediction stays the browser's
			expect(prediction.setCalls).toHaveLength(0);
			expect(prediction.value()).toBe(true);
			expect(await privacy.readWebRtcProtection()).toBe("protected");
		});

		it("Disconnect clears the extension's value: the browser's own setting applies again", async () => {
			await connect();
			await h.bridge.disconnectFromPopup();

			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(webRtc.ownValue()).toBeNull();
			expect(webRtc.value()).toBe("default");
			expect(webRtc.clearCalls.at(-1)).toEqual({ scope: "regular" });
		});

		it("a sign-out clears it too", async () => {
			await connect();
			await h.bridge.endFromPopup();

			expect(webRtc.ownValue()).toBeNull();
			expect(webRtc.value()).toBe("default");
		});

		it("a location change holds it across the swap", async () => {
			await connect();
			await h.bridge.connectFromPopup({ name: "Elsewhere", connect_location_id: { location_id: "location-2" } } as never);

			expect(h.api.authNetworkClient).toHaveBeenCalledTimes(2);
			expect(webRtc.value()).toBe("disable_non_proxied_udp");
			expect(webRtc.clearCalls).toHaveLength(0);
		});

		it("a connect another extension's proxy refuses holds nothing", async () => {
			h.chrome.setPriorityExtensionProxy(OTHER_PROXY);

			expect(await h.bridge.connectFromPopup(undefined)).toMatchObject({ ok: false, code: "proxy_other_extension" });

			expect(webRtc.ownValue()).toBeNull();
			expect(webRtc.value()).toBe("default");
		});

		it("an older version's connection, which never held WebRTC, is held at the next start", async () => {
			await h.seedLiveSession({ jwt: JWT });
			expect(webRtc.value()).toBe("default");

			await proxyManager.restoreState();

			expect(proxyManager.getState().enabled).toBe(true);
			expect(webRtc.value()).toBe("disable_non_proxied_udp");
		});

		it("a start that finds no proxy of its own clears a value a stopped background left behind", async () => {
			webRtc.setOwnValue("disable_non_proxied_udp");
			h.chrome.seedStorage({ proxy_enabled: false, proxy_config: null });

			await proxyManager.restoreState();

			expect(webRtc.ownValue()).toBeNull();
			expect(webRtc.value()).toBe("default");
		});

		it("a proxy setting that cannot be read leaves WebRTC held: a failed read never lets it go", async () => {
			await connect();
			const settings = h.chrome.chrome.proxy.settings as unknown as {
				get: (details: unknown, callback: (details?: unknown) => void) => void;
			};
			const read = settings.get;
			settings.get = (_details, callback) => {
				const runtime = h.chrome.chrome.runtime as { lastError?: { message: string } };
				runtime.lastError = { message: "unreadable" };
				try {
					callback(undefined);
				} finally {
					runtime.lastError = undefined;
				}
			};
			vi.spyOn(console, "error").mockImplementation(() => {});

			await proxyManager.restoreState();

			expect(webRtc.value()).toBe("disable_non_proxied_udp");
			expect(webRtc.clearCalls).toHaveLength(0);
			settings.get = read;
		});

		it("a start under another extension's proxy clears it: the extension's proxy is not the browser's", async () => {
			const seed = await h.seedLiveSession({ jwt: JWT });
			expect(seed.proxyHostLabel).toBeTruthy();
			webRtc.setOwnValue("disable_non_proxied_udp");
			h.chrome.setPriorityExtensionProxy(OTHER_PROXY);

			await proxyManager.restoreState();

			expect(webRtc.ownValue()).toBeNull();
		});
	});

	describe("Firefox", () => {
		beforeEach(() => {
			installFirefoxProxyApi();
		});

		it("a connect holds WebRTC to the proxy for every document, proxy_only, and turns DNS prefetch off", async () => {
			await connect();

			expect(webRtc.value()).toBe("proxy_only");
			expect(webRtc.levelOfControl()).toBe("controlled_by_this_extension");
			expect(prediction.value()).toBe(false);
			expect(prediction.levelOfControl()).toBe("controlled_by_this_extension");
			expect(await privacy.readWebRtcProtection()).toBe("protected");
		});

		it("Disconnect clears both", async () => {
			await connect();
			await h.bridge.disconnectFromPopup();

			expect(webRtc.ownValue()).toBeNull();
			expect(prediction.ownValue()).toBeNull();
			expect(webRtc.value()).toBe("default");
			expect(prediction.value()).toBe(true);
		});

		it("a start with the saved connection holds both; a start with none clears both", async () => {
			h.chrome.seedStorage({
				proxy_enabled: true,
				proxy_config: { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" },
			});
			await proxyManager.restoreState();
			expect(webRtc.value()).toBe("proxy_only");
			expect(prediction.value()).toBe(false);

			// the next start, after a disconnect whose release did not happen
			const fresh = await createBridgeHarness();
			installFirefoxProxyApi();
			const { proxyManager: restarted } = await import("../src/utils/proxy-manager");
			fresh.chrome.privacy.webRTCIPHandlingPolicy.setOwnValue("proxy_only");
			fresh.chrome.privacy.networkPredictionEnabled.setOwnValue(false);
			fresh.chrome.seedStorage({ proxy_enabled: false, proxy_config: null });

			await restarted.restoreState();

			expect(fresh.chrome.privacy.webRTCIPHandlingPolicy.ownValue()).toBeNull();
			expect(fresh.chrome.privacy.networkPredictionEnabled.ownValue()).toBeNull();
		});

		it("another extension's disable_non_proxied_udp is not enough: Firefox holds only proxied documents with it", async () => {
			webRtc.setPriorityExtension("disable_non_proxied_udp");

			await connect();

			expect(await privacy.readWebRtcProtection()).toBe("other_extension");
		});
	});

	describe("another extension, policy, or a browser that does not take the value", () => {
		it("another extension holds it: the proxy connects, the extension's value waits under it, and the popup is told", async () => {
			webRtc.setPriorityExtension("default");

			await connect();

			expect(h.chrome.levelOfControl()).toBe("controlled_by_this_extension");
			expect(webRtc.value()).toBe("default");
			expect(webRtc.ownValue()).toBe("disable_non_proxied_udp");
			expect(await privacy.readWebRtcProtection()).toBe("other_extension");

			// it goes: the extension's value applies
			webRtc.setPriorityExtension(null);
			expect(await privacy.readWebRtcProtection()).toBe("protected");
		});

		it("another extension holds it as strictly: nothing to say", async () => {
			webRtc.setPriorityExtension("disable_non_proxied_udp");

			await connect();

			expect(await privacy.readWebRtcProtection()).toBe("protected");
		});

		it("policy fixes it: the proxy connects, and the popup is told", async () => {
			webRtc.setPolicy("default");

			await connect();

			expect(proxyManager.getState().enabled).toBe(true);
			expect(await privacy.readWebRtcProtection()).toBe("policy");
		});

		it("a browser that refuses the value: the proxy connects, and the popup is told", async () => {
			webRtc.failSets("refused");
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});

			await connect();

			expect(proxyManager.getState().enabled).toBe(true);
			expect(webRtc.value()).toBe("default");
			expect(await privacy.readWebRtcProtection()).toBe("unavailable");
			expect(errors.mock.calls.some((call) => String(call[0]).includes("webRTCIPHandlingPolicy"))).toBe(true);
		});

		it("a browser without the privacy API: the proxy connects, and the popup is told", async () => {
			delete (h.chrome.chrome as { privacy?: unknown }).privacy;
			vi.spyOn(console, "error").mockImplementation(() => {});

			await connect();

			expect(proxyManager.getState().enabled).toBe(true);
			expect(await privacy.readWebRtcProtection()).toBe("unavailable");
			await h.bridge.disconnectFromPopup();
			expect(h.chrome.ownProxyValue()).toBeNull();
		});
	});
});

// The popup asks the background (background/index.ts), and Chromium's
// background tells an open popup when the setting changes hands.
describe("the background tells the popup", () => {
	let mock: ChromeMock;

	const settle = async () => {
		for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	};

	beforeEach(async () => {
		vi.resetModules();
		mock = installChromeMock();
		vi.doMock("../src/bridge/api", () => ({
			authNetworkClient: vi.fn(),
			removeNetworkClient: vi.fn(async () => true),
			activeProxyClientIds: vi.fn(async () => null),
			subscriptionBalance: vi.fn(async () => null),
		}));
		// the background's start (restore after 2 s) never runs here
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		await import("../src/background/index");
		await settle();
		mock.resetCalls();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.doUnmock("../src/bridge/api");
	});

	function ask(sender: chrome.runtime.MessageSender): Promise<unknown> {
		return new Promise((resolve) => {
			let answered = false;
			for (const responder of mock.onMessageResponders) {
				if (responder({ type: "GET_WEBRTC_PROTECTION" }, sender, resolve) === true) answered = true;
			}
			if (!answered) resolve(undefined);
		});
	}

	it("what WebRTC is held to, when the popup asks", async () => {
		mock.privacy.webRTCIPHandlingPolicy.setOwnValue("disable_non_proxied_udp");
		expect(await ask(POPUP_SENDER)).toEqual({ success: true, protection: "protected" });

		mock.privacy.webRTCIPHandlingPolicy.setPriorityExtension("default");
		expect(await ask(POPUP_SENDER)).toEqual({ success: true, protection: "other_extension" });
	});

	it("a content script is not answered", async () => {
		const page = { url: "https://site.example/", origin: "https://site.example", frameId: 0, tab: { id: 7 } };
		expect(await ask(page as unknown as chrome.runtime.MessageSender)).toBeUndefined();
	});

	it("another extension takes the setting while the popup is open: the popup is told", async () => {
		mock.privacy.webRTCIPHandlingPolicy.setOwnValue("disable_non_proxied_udp");
		expect(mock.privacy.webRTCIPHandlingPolicy.onChangeListeners).toHaveLength(1);

		mock.privacy.webRTCIPHandlingPolicy.setPriorityExtension("default");
		mock.privacy.webRTCIPHandlingPolicy.fireChange();
		await settle();

		expect(mock.runtimeMessages).toContainEqual({ type: "WEBRTC_PROTECTION", protection: "other_extension" });
	});
});
