// Hosted proxies as a part of Pro (src/utils/hosted-proxies.ts), outside the
// bridge (tests/bridge/hosted-proxies-pro.test.ts):
// - what the server's plan fields come to, and what the popup shows of them;
// - the health check's outcome for a proxy the server refuses;
// - the popup's connection manager, which shows no error for it;
// - the whole background (background/index.ts) in both proxy apis: Chromium's
//   setting (Chrome, Edge) and Firefox's listener. A browser whose proxy the
//   server refuses is not left offline, and is told that it connects directly.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeHarness, makeJwt, NETWORK_ID, OTHER_NETWORK_ID, type BridgeHarness } from "./bridge/harness";
import { installChromeMock, POPUP_SENDER, type ChromeMock } from "./chrome-mock";
import { minuteSchedule } from "./health-schedule";
import {
	DAY,
	END,
	PAGE_URL,
	PLAIN_OFFER,
	REFUSAL_MESSAGE,
	TRIAL_OFFER,
	announceStorage,
	clientId,
	installBrowserUi,
	proRefusal,
	provisioned,
	proxies,
	settle,
	type BrowserUi,
} from "./hosted-proxies-fixtures";
import {
	NO_HOSTED_PROXIES_VIEW as NOTHING,
	NO_PRO_STEP,
	closeGraceNotice,
	forgetHostedProxies,
	hostedProxiesView,
	keepHostedProxies,
	keptHostedProxies,
	noteHostedProxies,
	startHostedProxiesEnded,
} from "../src/utils/hosted-proxies";
import { watchHostedProxies, type HostedProxiesState, type HostedProxiesWatch } from "../src/utils/use-hosted-proxies";
import { ConnectionManager, type ConnectionStatus } from "../src/utils/connection-manager";
import { STORAGE_KEY_PROXY_CONNECT_CHECK } from "../src/utils/proxy-health-report";
import type { ConnectLocation } from "../src/utils/sdk-types";

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });
// what the toolbar icon says while the badge is on it
const GET_UR_PRO = "Get UR Pro to connect this browser";
const OTHER_JWT = makeJwt({ network_id: OTHER_NETWORK_ID });
const location1 = { connect_location_id: { location_id: "location-1" } } as ConnectLocation;
const location2 = { connect_location_id: { location_id: "location-2" } } as ConnectLocation;
// a network the server said something about, and the Pro step of each word
const TOLD = { ...NOTHING, networkId: NETWORK_ID, networkName: "testnet" };
const GRACE_STEP = { ...NO_PRO_STEP, step: "grace", canSkip: true, sells: true };
const PRO_STEP = { ...NO_PRO_STEP, step: "pro_required", sells: true };
const IN_GRACE = { ...TOLD, step: GRACE_STEP, endTime: END, graceEndTime: END };
const NEEDS_PRO = { ...TOLD, step: PRO_STEP, proRequired: true };

afterEach(() => {
	vi.useRealTimers();
	delete (globalThis as { browser?: unknown }).browser;
});

describe("what the server says, and what the popup shows of it", () => {
	let mock: ChromeMock;

	beforeEach(() => {
		mock = installChromeMock();
		mock.seedStorage({ by_jwt: JWT });
	});

	it("no field, included, a word it does not know, no plan: nothing is kept, and nothing shown", async () => {
		for (const list of [
			proxies(),
			proxies("included"),
			{ clients: null, plan: { hosted_proxies: "later" } },
			{ clients: null, plan: null },
			{ clients: null },
		]) {
			await noteHostedProxies(JWT, list);
			expect(mock.getStored("hosted_proxies"), JSON.stringify(list)).toBeUndefined();
			expect(await hostedProxiesView(END - DAY)).toEqual(NOTHING);
		}
	});

	it("grace: its date to the last millisecond of it, and no date once it passed", async () => {
		await noteHostedProxies(JWT, proxies("grace"));
		expect(await hostedProxiesView(END - 30 * DAY)).toEqual(IN_GRACE);
		expect(await hostedProxiesView(END - 1)).toEqual(IN_GRACE);
		expect(await hostedProxiesView(END)).toEqual(TOLD);
	});

	it("grace without an end time, or beside Pro: no notice, since no date was sent or none applies", async () => {
		await noteHostedProxies(JWT, { plan: { pro: false, hosted_proxies: "grace" } });
		expect(await hostedProxiesView(END - DAY)).toEqual(NOTHING);
		await noteHostedProxies(JWT, {
			plan: { pro: true, hosted_proxies: "grace", hosted_proxies_end_time: new Date(END).toISOString() },
		});
		expect(await hostedProxiesView(END - DAY)).toEqual(NOTHING);
	});

	it("the notice closes for the rest of the UTC day", async () => {
		await noteHostedProxies(JWT, proxies("grace"));
		const morning = Date.UTC(2030, 0, 20, 8);
		await closeGraceNotice(morning);
		expect(await hostedProxiesView(Date.UTC(2030, 0, 20, 23, 59, 59))).toEqual({ ...IN_GRACE, graceEndTime: null });
		expect(await hostedProxiesView(Date.UTC(2030, 0, 21))).toEqual(IN_GRACE);
	});

	it("pro_required replaces the grace, says no date, and Pro ends it", async () => {
		await noteHostedProxies(JWT, proxies("grace"));
		await noteHostedProxies(JWT, proxies("pro_required"));
		expect(await hostedProxiesView(END - DAY)).toEqual(NEEDS_PRO);

		await startHostedProxiesEnded(NETWORK_ID, END);
		expect(await hostedProxiesView(END)).toEqual({ ...NEEDS_PRO, ended: true });

		await noteHostedProxies(JWT, proxies("included"));
		expect(await hostedProxiesView(END)).toEqual(NOTHING);
	});

	it("what is known of the price stays through a read that says nothing of it", async () => {
		const reading = { prompt: "pro_required", endTime: 0 } as const;
		await keepHostedProxies(NETWORK_ID, reading, TRIAL_OFFER);
		await noteHostedProxies(JWT, proxies("pro_required"));
		expect((await hostedProxiesView()).offer).toEqual(TRIAL_OFFER);
		await keepHostedProxies(NETWORK_ID, reading, PLAIN_OFFER);
		expect((await hostedProxiesView()).offer).toEqual(PLAIN_OFFER);
		await keepHostedProxies(NETWORK_ID, reading, null);
		expect((await hostedProxiesView()).offer).toBeNull();
	});

	it("a damaged price is none", async () => {
		for (const offer of [1, "x", {}, { ...TRIAL_OFFER, yearlyPrice: "48" }, { ...TRIAL_OFFER, buttonKey: "buy" }]) {
			mock.seedStorage({ hosted_proxies: { networkId: NETWORK_ID, prompt: "pro_required", endTime: 0, offer } });
			expect(await hostedProxiesView(END), JSON.stringify(offer)).toEqual(NEEDS_PRO);
		}
	});

	it("belongs to its network: another's sign-in sees none of it, and an answer that comes late is dropped", async () => {
		await noteHostedProxies(JWT, proxies("pro_required"));
		await startHostedProxiesEnded(NETWORK_ID, END);
		mock.seedStorage({ by_jwt: OTHER_JWT });
		expect(await hostedProxiesView()).toEqual(NOTHING);
		expect(await keptHostedProxies(OTHER_NETWORK_ID)).toBeNull();

		await forgetHostedProxies();
		await noteHostedProxies(JWT, proxies("pro_required"));
		expect(mock.getStored("hosted_proxies")).toBeUndefined();
	});

	it("reads what is damaged in storage as nothing", async () => {
		for (const value of [null, "pro_required", 1, {}, { networkId: NETWORK_ID, prompt: "other" }, { prompt: "grace" }]) {
			mock.seedStorage({ hosted_proxies: value, hosted_proxies_ended: value });
			expect(await hostedProxiesView(END - DAY), JSON.stringify(value)).toEqual(NOTHING);
		}
	});
});

describe("the popup's watch", () => {
	let mock: ChromeMock;
	let ui: BrowserUi;
	let page: { visibilityState: string; listeners: Array<() => void> };
	let watch: HostedProxiesWatch | null;

	const asked = () => mock.runtimeMessages.filter((m) => (m as { type?: string }).type === "HOSTED_PROXIES").length;

	beforeEach(() => {
		mock = installChromeMock();
		ui = installBrowserUi(mock);
		mock.seedStorage({ by_jwt: JWT });
		page = { visibilityState: "visible", listeners: [] };
		vi.stubGlobal("document", {
			get visibilityState() {
				return page.visibilityState;
			},
			addEventListener: (_type: string, listener: () => void) => page.listeners.push(listener),
			removeEventListener: (_type: string, listener: () => void) => {
				page.listeners = page.listeners.filter((l) => l !== listener);
			},
		});
		watch = null;
	});

	afterEach(() => {
		watch?.stop();
	});

	it("shows what is kept at once, asks the background, and follows every change until it stops", async () => {
		await noteHostedProxies(JWT, proxies("grace"));
		announceStorage(mock);
		const states: HostedProxiesState[] = [];
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(END - DAY);
		watch = watchHostedProxies((state) => states.push(state));
		await settle();
		expect(states[0].view).toEqual(IN_GRACE);
		expect(asked()).toBe(1);

		await noteHostedProxies(JWT, proxies("pro_required"));
		await settle();
		expect(states.at(-1)?.view).toEqual(NEEDS_PRO);

		watch.stop();
		const seen = states.length;
		await noteHostedProxies(JWT, proxies("included"));
		await settle();
		expect(states).toHaveLength(seen);
		expect(page.listeners).toEqual([]);
	});

	it("asks again each time it comes back into view, as after Get Pro in another tab", async () => {
		watch = watchHostedProxies(() => {});
		await settle();
		page.visibilityState = "hidden";
		for (const listener of page.listeners) listener();
		expect(asked()).toBe(1);
		page.visibilityState = "visible";
		for (const listener of page.listeners) listener();
		expect(asked()).toBe(2);
	});

	it("the badge and its hover text go when it is shown in view, not in a tab behind", async () => {
		await noteHostedProxies(JWT, proxies("pro_required"));
		await startHostedProxiesEnded(NETWORK_ID, Date.now());
		await chrome.action.setBadgeText({ text: "!" });
		await chrome.action.setTitle({ title: GET_UR_PRO });
		page.visibilityState = "hidden";
		watch = watchHostedProxies(() => {});
		await settle();
		expect(ui.badge()).toBe("!");
		expect(ui.iconTitle()).toBe(GET_UR_PRO);

		page.visibilityState = "visible";
		for (const listener of page.listeners) listener();
		await settle();
		expect(ui.badge()).toBe("");
		expect(ui.iconTitle()).toBe("");
		expect(mock.getStored("hosted_proxies_ended")).toMatchObject({ seen: true });
	});

	it("answers the background whether it is in view, so it opens no second page", () => {
		watch = watchHostedProxies(() => {});
		const answer = () => {
			let answered: unknown;
			for (const respond of mock.onMessageResponders) {
				respond({ type: "HOSTED_PROXIES_ENDED" }, {} as chrome.runtime.MessageSender, (response) => {
					answered = response;
				});
			}
			return answered;
		};
		expect(answer()).toEqual({ shown: true });
		page.visibilityState = "hidden";
		expect(answer()).toEqual({ shown: false });
	});
});

describe("the health check of a proxy the server refuses", () => {
	let h: BridgeHarness;
	let health: typeof import("../src/utils/proxy-health");
	let clock: ReturnType<typeof minuteSchedule>;

	beforeEach(async () => {
		h = await createBridgeHarness();
		h.chrome.seedStorage({ by_jwt: JWT });
		h.api.authNetworkClient.mockImplementation(async () => provisioned(1));
		health = await import("../src/utils/proxy-health");
		clock = minuteSchedule(health);
		expect((await h.bridge.connectFromPopup(location1)).ok).toBe(true);
		h.chrome.resetCalls();
		vi.stubGlobal("fetch", async () => {
			throw new Error("no answer");
		});
	});

	it("is pro_required at the first failed check, before out of data, and the run changes nothing", async () => {
		h.api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
		h.api.subscriptionBalance.mockImplementation(async () => ({ balanceByteCount: 0, pro: false }));

		expect(await clock.check()).toBe("pro_required");

		expect(h.chrome.proxyValue()).toMatchObject({ mode: "fixed_servers" });
		expect(h.chrome.getStored("proxy_health_failures")).toBeUndefined();
		expect(h.chrome.getStored("proxy_health_report")).toBeUndefined();
		expect(h.chrome.getStored("proxy_failed_client_id")).toBeUndefined();
		expect(h.api.proxyClientLimit).not.toHaveBeenCalled();
	});

	it("is so at a connect's first check too", async () => {
		h.api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
		const sleep = async (ms: number) => clock.advance(ms);
		expect(await health.checkAfterConnect(health.defaultProxyHealthSettings(), clock.now, sleep)).toBe("pro_required");
	});

	it("no answer, no field, or the grace: the failure counts, and the traffic waits, as ever", async () => {
		for (const list of [null, proxies(), proxies("grace")]) {
			await h.bridge.disconnectFromPopup();
			expect((await h.bridge.connectFromPopup(location1)).ok).toBe(true);
			h.api.networkProxyList.mockImplementation(async () => list);
			expect([await clock.check(), await clock.check(), await clock.check()]).toEqual([
				"failing",
				"failing",
				"unreachable",
			]);
			expect(h.chrome.proxyValue()).toMatchObject({ mode: "fixed_servers" });
		}
	});

	it("a passing check asks nothing: a proxy that works is left alone", async () => {
		vi.stubGlobal("fetch", async () => ({ ok: true }));
		expect(await clock.check()).toBe("healthy");
		expect(h.api.networkProxyList).not.toHaveBeenCalled();
	});
});

describe("the popup's connection manager", () => {
	let mock: ChromeMock;

	beforeEach(() => {
		mock = installChromeMock();
		mock.seedStorage({ by_jwt: JWT });
	});

	function popup(answers: Record<string, unknown>) {
		const statuses: ConnectionStatus[] = [];
		const errors: Array<string | null> = [];
		const manager = new ConnectionManager(
			{ onStatusChange: (s) => statuses.push(s), onProxyChange: () => {}, onError: (e) => errors.push(e) },
			async (msg) => answers[msg.type as string],
		);
		return { manager, statuses, errors };
	}
	const off = { enabled: false, control: "available", intent: false };
	const on = { enabled: true, control: "ours", intent: true };
	const tell = (message: unknown) => {
		for (const listener of [...mock.onMessageListeners]) listener(message);
	};

	it("a refused connect: disconnected, with no error in its place", async () => {
		const { manager, errors } = popup({
			POPUP_CONNECT: { success: false, code: "proxy_pro_required", error: REFUSAL_MESSAGE, view: off },
		});
		expect(await manager.connect(location1)).toBe("pro_required");
		expect(manager.getStatus()).toBe("idle");
		expect(errors.filter((error) => error !== null)).toEqual([]);
	});

	// the background answers a connect once its first check ended, with what it
	// found (background/index.ts POPUP_CONNECT)
	it("a connect whose first check finds it: disconnected, never the wait for a provider", async () => {
		const { manager, statuses, errors } = popup({
			POPUP_CONNECT: { success: true, health: "pro_required", view: off },
		});
		expect(await manager.connect(location1)).toBe("pro_required");
		expect(statuses).toEqual(["connecting", "idle"]);
		expect(errors.filter((error) => error !== null)).toEqual([]);
	});

	it("opened during that check: the same", async () => {
		mock.seedStorage({ [STORAGE_KEY_PROXY_CONNECT_CHECK]: true });
		const { manager, statuses, errors } = popup({
			POPUP_CONNECT_CHECK: { success: true, health: "pro_required", view: off },
		});
		await manager.reattach(on as never);
		expect(statuses).toEqual(["connecting", "idle"]);
		expect(errors.filter((error) => error !== null)).toEqual([]);
	});

	it("open while the proxy comes off, and while it connects again", async () => {
		const { manager } = popup({});
		await manager.reattach(on as never);
		expect(manager.getStatus()).toBe("connected");
		tell({ type: "PROXY_HEALTH", outcome: "pro_required" });
		expect(manager.getStatus()).toBe("idle");
		tell({ type: "PROXY_RESUMED", view: on });
		expect(manager.getStatus()).toBe("connected");
	});
});

type Answer = Array<{ type: string } | null> | undefined;
type Listener = (details: { url: string }) => Answer | Promise<Answer>;

// Firefox's request-level proxy api, with the listeners it holds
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

for (const browser of ["Chromium (Chrome, Edge)", "Firefox"]) {
	describe(`the whole background, ${browser}`, () => {
		const firefox = browser === "Firefox";
		let mock: ChromeMock;
		let ui: BrowserUi;
		let listeners: Listener[];
		let api: Record<string, ReturnType<typeof vi.fn>>;
		let startups: Array<() => void>;

		// whether a page's request goes through the extension's proxy
		const proxied = async () =>
			firefox
				? Boolean((await listeners[0]?.({ url: "https://example.com/" }))?.[0])
				: mock.ownProxyValue() !== null;

		async function load(): Promise<void> {
			await import("../src/background/index");
			await settle();
		}
		const scheduledCheck = async () => {
			for (const listener of mock.onAlarmListeners) {
				listener({ name: "node-health-check", scheduledTime: 0, persistAcrossSessions: false });
			}
			await settle();
		};
		async function send(message: Record<string, unknown>, sender = POPUP_SENDER): Promise<unknown> {
			return new Promise((resolve) => {
				let async = false;
				for (const respond of mock.onMessageResponders) {
					if (respond(message, sender as chrome.runtime.MessageSender, resolve) === true) async = true;
				}
				if (!async) resolve("not answered");
			});
		}

		beforeEach(() => {
			vi.resetModules();
			mock = installChromeMock();
			ui = installBrowserUi(mock);
			startups = [];
			Object.assign(mock.chrome.runtime, {
				onStartup: { addListener: (listener: () => void) => startups.push(listener) },
			});
			listeners = firefox ? installFirefoxProxyApi() : [];
			let next = 2;
			api = {
				authNetworkClient: vi.fn(async () => provisioned(next++)),
				removeNetworkClient: vi.fn(async () => true),
				activeProxyClientIds: vi.fn(async () => null),
				subscriptionBalance: vi.fn(async () => null),
				subscriptionWindows: vi.fn(async () => null),
				issueWelcomeOffer: vi.fn(async () => null),
				proxyClientLimit: vi.fn(async () => null),
				networkProxyList: vi.fn(async () => null),
				proOffer: vi.fn(async () => null),
			};
			vi.doMock("../src/bridge/api", () => api);
			// the background's delayed start (restore after 2 s) never runs here
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
			vi.stubGlobal("fetch", async () => {
				throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED");
			});
			const config = { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" };
			mock.setProxyValue({
				mode: "fixed_servers",
				rules: { singleProxy: { scheme: "https", host: config.host, port: config.port } },
			});
			mock.seedStorage({
				by_jwt: JWT,
				own_session_id: "untagged",
				proxy_enabled: true,
				proxy_config: config,
				proxy_client_id: clientId(1),
				bridge_session: {
					clientId: clientId(1),
					instanceId: "aaaaaaaa-bbbb-cccc-dddd-000000000001",
					signedProxyId: "SIGNED1",
					proxyHost: "proxy.example.ur",
					httpsProxyPort: 8443,
					apiBaseUrl: "https://api.proxy.example.ur:8444",
					networkId: NETWORK_ID,
				},
			});
		});

		afterEach(() => {
			vi.doUnmock("../src/bridge/api");
		});

		it("the end while connected: one failed check, and the browser is online again and told so", async () => {
			api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
			await load();
			expect(await proxied()).toBe(true);

			await scheduledCheck();

			expect(await proxied()).toBe(false);
			expect(ui.tabs).toEqual([PAGE_URL]);
			expect(ui.badge()).toBe("!");
			// the pointer on the icon reads the offer
			expect(ui.iconTitle()).toBe(GET_UR_PRO);
			expect(api.removeNetworkClient).not.toHaveBeenCalled();
			expect(mock.getStored("bridge_session")).toMatchObject({ clientId: clientId(1) });

			// later checks have no proxy to check, and say nothing twice
			await scheduledCheck();
			expect(ui.tabs).toEqual([PAGE_URL]);
		});

		// the popup's own connection manager, with this background's answers
		it.each([
			["the server refuses it: the Pro step, never the wait for a provider", "pro_required" as const],
			["a server that says nothing of it: the wait for a provider, as ever", undefined],
		])("Connect, and no page loads in its first check. %s", async (_name, hosted) => {
			api.networkProxyList.mockImplementation(async () => proxies(hosted, [clientId(1)]));
			await load();
			let now = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => now);
			const statuses: ConnectionStatus[] = [];
			const errors: Array<string | null> = [];
			const manager = new ConnectionManager(
				{ onStatusChange: (s) => statuses.push(s), onProxyChange: () => {}, onError: (e) => errors.push(e) },
				(message) => send(message),
			);

			let result: string | undefined;
			void manager.connect().then((value) => {
				result = value;
			});
			// the check's tries, 2 seconds apart, and its 20 seconds
			for (let i = 0; i < 12 && result === undefined; i++) {
				await settle();
				now += 2_000;
				await vi.advanceTimersByTimeAsync(2_000);
			}
			await settle();

			const refused = hosted === "pro_required";
			expect(result).toBe(refused ? "pro_required" : "connected");
			expect(statuses).toEqual(["connecting", refused ? "idle" : "waiting"]);
			expect(errors.filter((error) => error !== null)).toEqual([]);
			expect(await proxied()).toBe(!refused);
			expect((await hostedProxiesView(now)).step.step).toBe(refused ? "pro_required" : "");
			manager.destroy();
		});

		it("no word from the server: the proxy stays set and the traffic waits, however long", async () => {
			await load();
			for (let i = 0; i < 5; i++) await scheduledCheck();
			expect(await proxied()).toBe(true);
			expect(ui.tabs).toEqual([]);
		});

		it("the browser starts after the end: asked at once, before a failed check", async () => {
			mock.seedStorage({ hosted_proxies: { networkId: NETWORK_ID, prompt: "grace", endTime: END, offer: null } });
			api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
			vi.spyOn(Date, "now").mockReturnValue(END + 1);
			await load();
			for (const listener of startups) listener();
			await settle();

			expect(await proxied()).toBe(false);
			expect(ui.tabs).toEqual([PAGE_URL]);
			expect(api.removeNetworkClient).not.toHaveBeenCalled();
		});

		it("the popup's word reads the plan, and an upgrade connects the browser again by itself", async () => {
			api.networkProxyList.mockImplementation(async () => proxies("pro_required", [clientId(1)]));
			await load();
			await scheduledCheck();
			expect(await proxied()).toBe(false);

			api.networkProxyList.mockImplementation(async () => proxies("included", [clientId(1)]));
			expect(await send({ type: "HOSTED_PROXIES" })).toEqual({ success: true, read: true });
			await settle();

			expect(await proxied()).toBe(true);
			expect(api.authNetworkClient).not.toHaveBeenCalled();
			expect(mock.getStored("by_jwt")).toBe(JWT);
			expect(ui.badge()).toBe("");
			expect(ui.iconTitle()).toBe("");
		});

		it("a location change that is refused leaves the browser online, with its client kept", async () => {
			api.authNetworkClient.mockImplementation(async () =>
				proRefusal({ upgrade_required: true, client_limit_exceeded: true }),
			);
			await load();

			const answer = await send({ type: "POPUP_CONNECT", location: location2 });

			expect(answer).toMatchObject({ success: false, code: "proxy_pro_required" });
			expect(await proxied()).toBe(false);
			expect(api.removeNetworkClient).not.toHaveBeenCalled();
			expect(mock.getStored("bridge_session")).toMatchObject({ clientId: clientId(1) });
			expect(ui.tabs).toEqual([PAGE_URL]);
		});

		it("the Pro step's button opens ur.io in a tab, and only that tab's end forgets it", async () => {
			mock.seedStorage({ hosted_proxies: { networkId: NETWORK_ID, prompt: "pro_required", endTime: 0, offer: null } });
			await load();

			expect(await send({ type: "OPEN_PRO" })).toEqual({ success: true });
			expect(ui.tabs).toEqual(["https://ur.io/app/offer?entry=feature_gate&from=extension"]);
			expect(mock.sessionData.get("pro_tab")).toMatchObject({ tabId: 101, networkId: NETWORK_ID });

			ui.closeTab(7);
			await settle();
			expect(mock.sessionData.has("pro_tab")).toBe(true);
			ui.closeTab(101);
			await settle();
			expect(mock.sessionData.has("pro_tab")).toBe(false);
			// what was paid in it is still waited for
			expect(mock.getStored("pro_purchase")).toMatchObject({ networkId: NETWORK_ID });
		});

		it("a plan that is not read is said to be so", async () => {
			await load();
			expect(await send({ type: "HOSTED_PROXIES" })).toEqual({ success: true, read: false });
		});

		it("a web page's content script gets no answer to the popup's word", async () => {
			await load();
			const contentScript = { url: "https://site.example/page", origin: "https://site.example", tab: { id: 7 } };
			expect(await send({ type: "HOSTED_PROXIES" }, contentScript as never)).toBe("not answered");
			expect(await send({ type: "OPEN_PRO" }, contentScript as never)).toBe("not answered");
			expect(ui.tabs).toEqual([]);
			expect(api.networkProxyList).not.toHaveBeenCalled();
		});
	});
}
