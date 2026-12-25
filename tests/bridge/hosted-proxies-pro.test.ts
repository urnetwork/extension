// Hosted proxies as a part of Pro, in the bridge (src/utils/hosted-proxies.ts,
// src/bridge/background.ts). The server says what a network has beside its
// proxies, and refuses a create with the reason "proxy_pro_required".
//
// - That refusal must never cost the user their proxy. The bridge answers the
//   plan cap's refusal by giving the install's client back and creating again;
//   the server keeps a refused network's proxy, for a later upgrade to turn
//   back on, so a client given back for this refusal would be lost with nothing
//   in its place. Every path that creates one is held to it, with the flags the
//   server sends and with client_limit_exceeded set beside them.
// - A browser that is connected through the refused proxy would be offline: it
//   is taken off it, and told, and never without the server's word.
// - After an upgrade it connects again by itself, through the client it kept.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeHarness, makeJwt, NETWORK_ID, OTHER_NETWORK_ID, type BridgeHarness, type FakePort } from "./harness";
import { networkToken, noAnswer, serveApi } from "./fake-api";
import { SYSTEM_PROXY } from "../chrome-mock";
import {
	DAY,
	END,
	HOUR,
	PAGE_URL,
	PLAIN_OFFER,
	REFUSAL_MESSAGE,
	TRIAL_OFFER,
	installBrowserUi,
	clientId,
	proRefusal,
	provisioned,
	proxies,
	settle,
	type BrowserUi,
} from "../hosted-proxies-fixtures";
import type { ConnectLocation } from "../../src/utils/sdk-types";

const JWT = networkToken({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });
const KEPT = "hosted_proxies";
const ENDED = "hosted_proxies_ended";
const ALARM = "urn-hosted-proxies";
const location2 = { connect_location_id: { location_id: "location-2" } } as ConnectLocation;

const FLAGS: Array<[string, Record<string, boolean>]> = [
	["upgrade_required alone, as the server sends it", { upgrade_required: true, client_limit_exceeded: false }],
	["client_limit_exceeded beside it", { upgrade_required: true, client_limit_exceeded: true }],
	["neither flag", {}],
];

describe("hosted proxies as a part of Pro", () => {
	let h: BridgeHarness;
	let app: FakePort;
	let ui: BrowserUi;
	let next: number;

	const stored = (key: string) => h.chrome.getStored(key) as Record<string, unknown> | undefined;
	const keptProRequired = { [KEPT]: { networkId: NETWORK_ID, prompt: "pro_required", endTime: 0, offer: null } };
	const keptGrace = { [KEPT]: { networkId: NETWORK_ID, prompt: "grace", endTime: END, offer: null } };
	const host = (n: number) => ({ rules: { singleProxy: { host: `SIGNED${n}.proxy.example.ur` } } });
	const reasons = () =>
		app.events.filter((e) => e.event === "SESSION_CHANGED").map((e) => (e.payload as { reason: string }).reason);
	const messages = (type: string) => h.chrome.runtimeMessages.filter((m) => (m as { type?: string }).type === type);
	const at = (time: number) => vi.setSystemTime(time);

	// connected at location-1 through client 1
	async function connected(): Promise<void> {
		expect((await app.request("CONNECT", { locationId: "location-1" })).ok).toBe(true);
		expect(h.chrome.proxyValue()).toMatchObject(host(1));
		h.api.authNetworkClient.mockClear();
		h.chrome.resetCalls();
		app.events.length = 0;
	}

	// the install's client is where it was: on the server, and saved
	function expectClientKept(n: number): void {
		expect(h.api.removeNetworkClient).not.toHaveBeenCalled();
		expect(h.chrome.getStored("pending_release_clients")).toBeUndefined();
		expect(stored("bridge_session")).toMatchObject({ clientId: clientId(n), signedProxyId: `SIGNED${n}` });
		expect(h.chrome.getStored("proxy_client_id")).toBe(clientId(n));
	}

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		at(END - 10 * DAY);
		h = await createBridgeHarness();
		ui = installBrowserUi(h.chrome);
		h.chrome.seedSignIn(JWT);
		next = 1;
		h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
		app = h.connect();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("a server that says nothing of it", () => {
		it("a connect, a location change and a renewal ask nothing more, and keep nothing", async () => {
			serveApi({ "POST /auth/network-refresh": () => ({ json: { by_jwt: JWT } }) });
			await connected();
			expect((await app.request("CONNECT", { locationId: "location-2" })).ok).toBe(true);
			expect((await app.request("RENEW_SESSION")).data).toEqual({ status: "renewed" });
			await settle();

			expect(h.api.networkProxyList).not.toHaveBeenCalled();
			expect(h.api.proOffer).not.toHaveBeenCalled();
			expect(stored(KEPT)).toBeUndefined();
			expect(stored(ENDED)).toBeUndefined();
			expect(ui.tabs).toEqual([]);
		});

		it("the popup's read of a plan without the field keeps nothing, and leaves the connection alone", async () => {
			await connected();
			h.api.networkProxyList.mockImplementation(async () => proxies());

			await h.bridge.hostedProxiesForPopup();

			expect(stored(KEPT)).toBeUndefined();
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
			expect(h.chrome.proxySettingsSetCalls).toEqual([]);
			expect(h.chrome.proxySettingsClearCalls).toEqual([]);
			expect(h.api.proOffer).not.toHaveBeenCalled();
		});

		it("the plan cap's refusal still gives the install's client back for its replacement", async () => {
			await connected();
			h.api.authNetworkClient.mockImplementationOnce(async () => ({
				proxy_config_result: null,
				error: { message: "limit", client_limit_exceeded: true, upgrade_required: true },
			}));

			expect((await app.request("CONNECT", { locationId: "location-2" })).ok).toBe(true);

			expect(h.api.authNetworkClient).toHaveBeenCalledTimes(2);
			expect(h.api.removeNetworkClient).toHaveBeenCalledWith(clientId(1), JWT);
			expect(h.chrome.proxyValue()).toMatchObject(host(2));
		});

		it("another refusal with upgrade_required alone is no refusal for Pro", async () => {
			await connected();
			h.api.authNetworkClient.mockImplementationOnce(async () => ({
				proxy_config_result: null,
				error: { message: "a unique exit is part of Pro", upgrade_required: true, reason: "unique_exit_pro_required" },
			}));

			const res = await app.request("CONNECT", { locationId: "location-2" });

			expect(res).toMatchObject({ ok: false, code: "upgrade_required" });
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
			expect(stored(KEPT)).toBeUndefined();
		});
	});

	for (const [name, flags] of FLAGS) {
		describe(`a refused create never costs the install its proxy: ${name}`, () => {
			const refuse = () => h.api.authNetworkClient.mockImplementation(async () => proRefusal(flags));

			it("a location change from ur.io while connected", async () => {
				await connected();
				refuse();

				const res = await app.request("CONNECT", { locationId: "location-2" });

				expect(res).toMatchObject({ ok: false, error: REFUSAL_MESSAGE, code: "proxy_pro_required" });
				expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
				expectClientKept(1);
				expect(stored("bridge_session")).toMatchObject({ locationId: "location-1" });
				// the server refuses the proxy it had too: off, not waiting at it
				expect(h.chrome.ownProxyValue()).toBeNull();
				expect(h.chrome.getStored("proxy_health_report")).toBeUndefined();
			});

			it("a location change from the popup while connected", async () => {
				await connected();
				refuse();

				expect(await h.bridge.connectFromPopup(location2)).toEqual({
					ok: false,
					error: REFUSAL_MESSAGE,
					code: "proxy_pro_required",
				});

				expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
				expectClientKept(1);
			});

			it("a location picked while disconnected: the client that stood in comes off again", async () => {
				await connected();
				await app.request("DISCONNECT");
				h.chrome.resetCalls();
				refuse();

				const res = await app.request("SET_LOCATION", { locationId: "location-2" });

				expect(res).toMatchObject({ ok: false, code: "proxy_pro_required" });
				expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
				expectClientKept(1);
				expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
				// the user was not connected: nothing came off, and nothing is to resume
				expect(stored(ENDED)).toBeUndefined();
				expect(ui.tabs).toEqual([]);
				expect(ui.badge()).toBe("");
			});

			it("the move to a sign-in of the extension's own, connected", async () => {
				await connected();
				refuse();
				const own = networkToken({ network_id: NETWORK_ID, session_id: "0d0d0d0d-0000-4000-8000-000000000004" });
				serveApi({
					"POST /auth/code-create": () => ({ json: { auth_code: "code-1" } }),
					"POST /auth/code-login": () => ({ json: { by_jwt: own } }),
				});

				expect(await h.bridge.migrateToOwnSignIn()).toBe("migrated");
				await settle();

				expect(h.chrome.heldToken()).toBe(own);
				expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
				expectClientKept(1);
				// the connect after an upgrade replaces it with one of the own sign-in
				expect(stored("bridge_session")).toMatchObject({ replaceOnConnect: true });
				expect(h.chrome.ownProxyValue()).toBeNull();
				expect(ui.tabs).toEqual([PAGE_URL]);
			});

			it("the replacement of an older version's pool at the browser's start", async () => {
				h.chrome.seedStorage({
					proxy_enabled: true,
					multi_ip_client_ids: JSON.stringify(["pool-1", "pool-2"]),
					multi_ip_slots: JSON.stringify([{ host: "SIGNEDP.proxy.example.ur", port: 8443 }]),
				});
				h.chrome.setProxyValue({ mode: "pac_script", pacScript: { data: "pool" } });
				refuse();

				await h.bridge.migrateLegacyMultiIp();
				// and the starts after it, with the pool's proxy off
				await h.bridge.migrateLegacyMultiIp();

				expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
				expect(h.api.removeNetworkClient).not.toHaveBeenCalled();
				expect(h.chrome.getStored("multi_ip_client_ids")).toBe(JSON.stringify(["pool-1", "pool-2"]));
				expect(h.chrome.ownProxyValue()).toBeNull();
			});
		});
	}

	it("the move to a sign-in of its own while disconnected keeps the client the server refuses", async () => {
		await connected();
		await app.request("DISCONNECT");
		h.api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
		const own = networkToken({ network_id: NETWORK_ID, session_id: "0d0d0d0d-0000-4000-8000-000000000004" });
		serveApi({
			"POST /auth/code-create": () => ({ json: { auth_code: "code-1" } }),
			"POST /auth/code-login": () => ({ json: { by_jwt: own } }),
		});

		expect(await h.bridge.migrateToOwnSignIn()).toBe("migrated");
		await settle();

		expectClientKept(1);
		expect(stored("bridge_session")).toMatchObject({ replaceOnConnect: true });
	});

	it("a first connect that is refused: no proxy, no error of a limit, and the popup's screen", async () => {
		h.api.authNetworkClient.mockImplementation(async () => proRefusal());

		const res = await app.request("CONNECT", {});

		expect(res).toMatchObject({ ok: false, code: "proxy_pro_required" });
		expect(h.chrome.proxySettingsSetCalls).toEqual([]);
		expect(stored(KEPT)).toEqual({ networkId: NETWORK_ID, prompt: "pro_required", endTime: 0, offer: null });
	});

	describe("a connect once the server said that the network needs Pro", () => {
		beforeEach(async () => {
			await connected();
			await app.request("DISCONNECT");
			h.chrome.seedStorage(keptProRequired);
			h.chrome.resetCalls();
		});

		it("asks the server first, and sets no proxy while it is refused", async () => {
			h.api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));

			const res = await app.request("CONNECT", { locationId: "location-1" });

			expect(res).toMatchObject({ ok: false, code: "proxy_pro_required" });
			expect(h.chrome.proxySettingsSetCalls).toEqual([]);
			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
			expectClientKept(1);
		});

		it("a list that does not come back blocks nobody: the connect goes on, through the same client", async () => {
			const res = await app.request("CONNECT", { locationId: "location-1" });

			expect(res.ok).toBe(true);
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
			expectClientKept(1);
			// the server's last word is still known, for the next time it is asked
			expect(stored(KEPT)).toMatchObject({ prompt: "pro_required" });
		});

		it("nor one that needs a new client: a server that refuses it says so itself", async () => {
			h.api.authNetworkClient.mockImplementation(async () => proRefusal());

			const res = await app.request("CONNECT", { locationId: "location-2" });

			expect(res).toMatchObject({ ok: false, code: "proxy_pro_required" });
			expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
			expectClientKept(1);
		});

		it("connects at once when the network has Pro by now, through the same client", async () => {
			h.api.networkProxyList.mockImplementation(async () => proxies("included", [clientId(1)]));

			expect((await app.request("CONNECT", { locationId: "location-1" })).ok).toBe(true);

			expect(h.chrome.proxyValue()).toMatchObject(host(1));
			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
			expect(stored(KEPT)).toBeUndefined();
		});

		it("is not told another network's word", async () => {
			h.chrome.seedSignIn(networkToken({ network_id: OTHER_NETWORK_ID }));

			expect((await app.request("CONNECT", {})).ok).toBe(true);

			expect(h.api.networkProxyList).not.toHaveBeenCalled();
		});
	});

	describe("the grace", () => {
		beforeEach(() => {
			h.chrome.seedStorage(keptGrace);
		});

		it("the last millisecond connects with no question asked", async () => {
			at(END - 1);

			await connected();

			expect(h.api.networkProxyList).not.toHaveBeenCalled();
		});

		it("a location change works, at the cap of one proxy too", async () => {
			await connected();
			h.api.authNetworkClient.mockImplementationOnce(async () => ({
				proxy_config_result: null,
				error: { message: "limit", client_limit_exceeded: true, upgrade_required: true },
			}));

			expect((await app.request("CONNECT", { locationId: "location-2" })).ok).toBe(true);

			expect(h.chrome.proxyValue()).toMatchObject(host(2));
			expect(stored(KEPT)).toMatchObject({ prompt: "grace", endTime: END });
		});

		it("at the end the server is asked, and refuses", async () => {
			await connected();
			await app.request("DISCONNECT");
			at(END);
			h.api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
			h.chrome.resetCalls();

			const res = await app.request("CONNECT", { locationId: "location-1" });

			expect(res).toMatchObject({ ok: false, code: "proxy_pro_required" });
			expect(h.chrome.proxySettingsSetCalls).toEqual([]);
			expect(stored(KEPT)).toMatchObject({ prompt: "pro_required" });
			expectClientKept(1);
		});

		it("this computer's clock alone ends nothing: the server still says grace, or does not answer", async () => {
			at(END + DAY);
			h.api.networkProxyList.mockImplementationOnce(async () => proxies("grace"));
			expect((await app.request("CONNECT", { locationId: "location-1" })).ok).toBe(true);
			await app.request("DISCONNECT");
			expect((await app.request("CONNECT", { locationId: "location-1" })).ok).toBe(true);

			expect(h.api.networkProxyList).toHaveBeenCalledTimes(2);
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
		});
	});

	describe("the end while connected", () => {
		beforeEach(async () => {
			await connected();
			h.api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
			h.chrome.seedStorage(keptProRequired);
		});

		it("takes the proxy off, gives nothing back, and says so everywhere", async () => {
			await h.bridge.endRefusedProxy();

			// the browser's own settings, as after a Disconnect
			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(h.chrome.getStored("proxy_enabled")).toBe(false);
			expect(h.chrome.privacy.webRTCIPHandlingPolicy.ownValue()).toBeNull();
			expectClientKept(1);
			// never silently: the badge, the extension's page, an open popup, ur.io
			expect(ui.badge()).toBe("!");
			expect(ui.tabs).toEqual([PAGE_URL]);
			expect(messages("PROXY_HEALTH")).toEqual([{ type: "PROXY_HEALTH", outcome: "pro_required" }]);
			expect(reasons()).toEqual(["pro_required"]);
			expect(stored(ENDED)).toMatchObject({ networkId: NETWORK_ID, opened: true, seen: false });
		});

		it("says it once, however often it is asked", async () => {
			await Promise.all([h.bridge.endRefusedProxy(), h.bridge.endRefusedProxy()]);
			await h.bridge.endRefusedProxy();
			await h.bridge.hostedProxiesForPopup();

			expect(ui.tabs).toEqual([PAGE_URL]);
			expect(reasons()).toEqual(["pro_required"]);
		});

		it("an open popup shows it: no tab", async () => {
			ui.setPopup({ shown: true });

			await h.bridge.endRefusedProxy();

			expect(ui.tabs).toEqual([]);
			expect(ui.badge()).toBe("!");
		});

		it("with no window to open the page in, the next try opens it, once", async () => {
			const { tellHostedProxiesEnded } = await import("../../src/utils/hosted-proxies");
			ui.setWindow(false);
			await h.bridge.endRefusedProxy();
			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(ui.tabs).toEqual([]);
			expect(ui.badge()).toBe("!");

			ui.setWindow(true);
			await tellHostedProxiesEnded();
			await tellHostedProxiesEnded();

			expect(ui.tabs).toEqual([PAGE_URL]);
		});

		it("shown: the badge goes, and stays gone at the next start", async () => {
			const { hostedProxiesEndedSeen, tellHostedProxiesEnded } = await import("../../src/utils/hosted-proxies");
			await h.bridge.endRefusedProxy();

			await hostedProxiesEndedSeen();
			await tellHostedProxiesEnded();

			expect(ui.badge()).toBe("");
			expect(ui.tabs).toEqual([PAGE_URL]);
			// the page still says that the browser connects directly
			expect(stored(ENDED)).toMatchObject({ seen: true });
		});

		it("a browser that keeps the setting is not said to connect directly", async () => {
			const settings = chrome.proxy.settings as unknown as { clear: (d: unknown, cb?: () => void) => void };
			const clear = settings.clear;
			settings.clear = (_details, callback) => {
				(chrome.runtime as { lastError?: unknown }).lastError = { message: "not now" };
				callback?.();
				(chrome.runtime as { lastError?: unknown }).lastError = undefined;
			};

			await h.bridge.endRefusedProxy();
			expect(ui.tabs).toEqual([]);
			expect(ui.badge()).toBe("");
			expect(h.chrome.proxyValue()).toMatchObject(host(1));

			settings.clear = clear;
			await h.bridge.endRefusedProxy();
			expect(ui.tabs).toEqual([PAGE_URL]);
			expect(h.chrome.ownProxyValue()).toBeNull();
		});

		it("an answer that no longer refuses it, or a Disconnect, came first: nothing is taken off or said", async () => {
			h.chrome.seedStorage({ [KEPT]: undefined });
			await h.bridge.endRefusedProxy();
			expect(h.chrome.proxyValue()).toMatchObject(host(1));

			h.chrome.seedStorage(keptProRequired);
			await app.request("DISCONNECT");
			await h.bridge.endRefusedProxy();
			expect(ui.tabs).toEqual([]);
			expect(stored(ENDED)).toBeUndefined();
		});

		it("the popup's read finds it as well: Pro that lapsed, or the end", async () => {
			h.chrome.seedStorage({ [KEPT]: undefined });

			await h.bridge.hostedProxiesForPopup();

			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(stored(KEPT)).toMatchObject({ prompt: "pro_required" });
		});

		it("at the browser's start, asked at once when it is in question, and left alone when it is not", async () => {
			await h.bridge.hostedProxiesAtBrowserStart();
			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(ui.tabs).toEqual([PAGE_URL]);

			// taken off: later starts ask nothing
			h.api.networkProxyList.mockClear();
			await h.bridge.hostedProxiesAtBrowserStart();
			expect(h.api.networkProxyList).not.toHaveBeenCalled();
		});

		it("at the browser's start in the grace, or with nothing kept: no question", async () => {
			h.api.networkProxyList.mockClear();
			for (const kept of [keptGrace, { [KEPT]: undefined }]) {
				h.chrome.seedStorage(kept);
				await h.bridge.hostedProxiesAtBrowserStart();
			}
			expect(h.api.networkProxyList).not.toHaveBeenCalled();
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
		});
	});

	describe("after an upgrade", () => {
		const renewed = networkToken({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1", pro: true, jti: "2" });
		let api: ReturnType<typeof serveApi>;

		const upgrade = () => h.api.networkProxyList.mockImplementation(async () => proxies("included", [clientId(1)]));
		const alarm = async () => {
			for (const listener of h.chrome.onAlarmListeners) {
				listener({ name: ALARM, scheduledTime: Date.now(), persistAcrossSessions: false });
			}
			await settle();
		};
		function expectResumed(): void {
			// the same client, with nothing created and nothing signed in
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
			expectClientKept(1);
			expect(api.callsTo("POST /auth/code-login")).toEqual([]);
			expect(stored(KEPT)).toBeUndefined();
			expect(stored(ENDED)).toBeUndefined();
			expect(ui.badge()).toBe("");
			expect(h.chrome.alarms.has(ALARM)).toBe(false);
			expect(reasons().at(-1)).toBe("connect");
			expect(messages("PROXY_RESUMED")).toMatchObject([{ view: { enabled: true } }]);
		}

		beforeEach(async () => {
			await connected();
			h.api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
			h.chrome.seedStorage(keptProRequired);
			api = serveApi({ "POST /auth/network-refresh": () => ({ json: { by_jwt: renewed } }) });
			await h.bridge.endRefusedProxy();
			expect(h.chrome.ownProxyValue()).toBeNull();
		});

		it("ur.io's renewal after the payment connects it again, where it was", async () => {
			upgrade();

			expect((await app.request("RENEW_SESSION")).data).toEqual({ status: "renewed" });
			await settle();

			expect(h.chrome.heldToken()).toBe(renewed);
			expectResumed();
		});

		it("so does an older page's push, whose renewal got no answer", async () => {
			api = serveApi({ "POST /auth/network-refresh": noAnswer });
			upgrade();

			expect((await app.request("REFRESH_JWT", { byJwt: renewed })).data).toMatchObject({ status: "refreshed" });
			await settle();

			expectResumed();
		});

		it("so does the popup, or the extension's page coming back into view", async () => {
			upgrade();

			await h.bridge.hostedProxiesForPopup();

			expectResumed();
		});

		it("so does a new sign-in, once the browser had restarted and no token was at hand", async () => {
			h.chrome.restartBrowser();
			h.api.networkProxyList.mockClear();
			upgrade();
			// the word can't be read, so Pro does not show, and a connect asks for
			// the sign-in rather than set a proxy the server last refused
			const reads: boolean[] = [];
			await h.bridge.hostedProxiesForPopup((read) => reads.push(read));
			expect(reads).toEqual([false]);
			expect(await app.request("CONNECT", { locationId: "location-1" })).toMatchObject({
				ok: false,
				code: "sign_in_required",
			});
			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(h.api.networkProxyList).not.toHaveBeenCalled();
			expect(stored(ENDED)).toBeDefined();
			expect(stored(KEPT)).toBeDefined();

			serveApi({ "POST /auth/code-login": () => ({ json: { by_jwt: renewed } }) });
			expect(await h.bridge.signInWithCode("code-1")).toEqual({ success: true });
			await settle();

			expect(h.api.networkProxyList).toHaveBeenCalledWith(renewed);
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
			expect(stored(KEPT)).toBeUndefined();
			expect(stored(ENDED)).toBeUndefined();
			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
		});

		it("so does its own read, for an upgrade bought elsewhere: hourly for a day, then daily", async () => {
			const t0 = Date.now();
			expect(h.chrome.alarms.get(ALARM)).toEqual({ when: t0 + HOUR });

			at(t0 + DAY - 1);
			await alarm();
			expect(h.chrome.alarms.get(ALARM)).toEqual({ when: t0 + DAY - 1 + HOUR });
			at(t0 + DAY);
			await alarm();
			expect(h.chrome.alarms.get(ALARM)).toEqual({ when: t0 + 2 * DAY });
			expect(h.chrome.ownProxyValue()).toBeNull();

			upgrade();
			await alarm();
			expectResumed();
		});

		it("asks for its client first: one the server still has is applied, and the question ends", async () => {
			upgrade();
			h.api.activeProxyClientIds.mockImplementation(async () => new Set([clientId(1)]));
			await alarm();
			expectResumed();
			expect(stored("proxy_failed_client_id")).toBeUndefined();
		});

		it("a client the idle reap removed meanwhile is replaced, and the browser is not left at a dead proxy", async () => {
			upgrade();
			h.api.activeProxyClientIds.mockImplementation(async () => new Set());
			await alarm();
			expect(h.api.authNetworkClient).toHaveBeenCalledTimes(1);
			expect(h.chrome.proxyValue()).toMatchObject(host(2));
			expect(stored("bridge_session")).toMatchObject({ clientId: clientId(2), locationId: "location-1" });
			expect(stored(ENDED)).toBeUndefined();
			expect(ui.badge()).toBe("");
		});

		it("a server that no longer says anything of it does too", async () => {
			h.api.networkProxyList.mockImplementation(async () => proxies());
			await alarm();
			expectResumed();
		});

		it("no answer: still off, and asked again", async () => {
			h.api.networkProxyList.mockImplementation(async () => null);
			await alarm();

			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(stored(KEPT)).toMatchObject({ prompt: "pro_required" });
			expect(h.chrome.alarms.has(ALARM)).toBe(true);
		});

		it("not after the user disconnected: Connect is theirs", async () => {
			await app.request("DISCONNECT");
			expect(h.chrome.alarms.has(ALARM)).toBe(false);
			upgrade();

			await h.bridge.hostedProxiesForPopup();

			expect(h.chrome.ownProxyValue()).toBeNull();
			expect(stored(KEPT)).toBeUndefined();
			// and it connects as ever
			expect((await app.request("CONNECT", { locationId: "location-1" })).ok).toBe(true);
			expect(h.chrome.proxyValue()).toMatchObject(host(1));
		});

		it("a sign-out leaves nothing of it for the next network", async () => {
			await h.bridge.endFromPopup();

			expect(stored(KEPT)).toBeUndefined();
			expect(stored(ENDED)).toBeUndefined();
			expect(ui.badge()).toBe("");
			expect(h.chrome.alarms.has(ALARM)).toBe(false);
		});

		it("a worker start says it still, and sets a dropped alarm again", async () => {
			h.chrome.alarms.delete(ALARM);
			await chrome.action.setBadgeText({ text: "" });

			h.bridge.initBridge();
			await settle();

			expect(ui.badge()).toBe("!");
			expect(ui.tabs).toEqual([PAGE_URL]);
			expect(h.chrome.alarms.has(ALARM)).toBe(true);
		});
	});

	describe("what a year of Pro costs", () => {
		it("is what the server last said, in the grace too, and nothing once it does not say", async () => {
			for (const word of ["pro_required", "grace"] as const) {
				h.api.networkProxyList.mockImplementation(async () => proxies(word));
				for (const offer of [null, PLAIN_OFFER, TRIAL_OFFER, null]) {
					h.api.proOffer.mockImplementation(async () => offer);
					await h.bridge.hostedProxiesForPopup();
					expect(stored(KEPT), word).toMatchObject({ prompt: word, offer });
				}
			}
		});

		it("the popup hears whether the plan was read before the price is", async () => {
			h.api.networkProxyList.mockImplementation(async () => proxies("pro_required"));
			let price: (offer: null) => void = () => {};
			h.api.proOffer.mockImplementation(() => new Promise<null>((resolve) => (price = resolve)));
			const heard: boolean[] = [];

			const all = h.bridge.hostedProxiesForPopup((read) => heard.push(read));
			await settle();
			expect(heard).toEqual([true]);
			price(null);
			await all;

			h.api.networkProxyList.mockImplementation(async () => null);
			h.api.proOffer.mockImplementation(async () => null);
			await h.bridge.hostedProxiesForPopup((read) => heard.push(read));
			expect(heard).toEqual([true, false]);
		});
	});

	it("a network whose token says Pro, and that was told nothing, is not asked about", async () => {
		h.chrome.seedSignIn(makeJwt({ network_id: NETWORK_ID, pro: true }));

		await h.bridge.hostedProxiesForPopup();
		expect(h.api.networkProxyList).not.toHaveBeenCalled();

		// one that was told something is: its Pro may have lapsed since
		h.chrome.seedStorage(keptProRequired);
		await h.bridge.hostedProxiesForPopup();
		expect(h.api.networkProxyList).toHaveBeenCalledTimes(1);
	});
});
