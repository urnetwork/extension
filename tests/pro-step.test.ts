// The Pro step from the sign-in to Connect, through the real bridge
// (src/bridge/background.ts), the popup's watch (src/utils/use-hosted-proxies.ts)
// and the purchase that is waited for (src/utils/pro-step.ts); how it is drawn is
// in tests/popup-connect-screen.test.ts, and when it sells in the sdk's
// test/pro_step.test.ts. The rules that matter most:
// - a plan that could not be read keeps nobody from Connect;
// - a payment that arrives late is not offered a second time by itself, and
//   nobody is kept from paying: "I haven't paid" is there from the start, and
//   after an hour the button is back;
// - the extension's sign-in is given to the tab it opened itself, once, and to
//   no other page;
// - the welcome offer's time starts with the step in the user's view, and with
//   nothing less.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeHarness, NETWORK_ID, OTHER_NETWORK_ID, type BridgeHarness, type FakePort } from "./bridge/harness";
import { networkToken, noAnswer, serveApi, type ApiRoute, type FakeApi } from "./bridge/fake-api";
import {
	DAY,
	END,
	HOUR,
	PLAIN_OFFER,
	TRIAL_OFFER,
	announceStorage,
	installBrowserUi,
	provisioned,
	proxies,
	settle,
	welcomeOffer,
	type BrowserUi,
} from "./hosted-proxies-fixtures";
import { watchHostedProxies, type HostedProxiesState, type HostedProxiesWatch } from "../src/utils/use-hosted-proxies";
import { NO_HOSTED_PROXIES_VIEW } from "../src/utils/hosted-proxies";
import { PRO_STEP_NOT_PAID_URL, PRO_STEP_URL, forgetProPurchase, watchProStepShown } from "../src/utils/pro-step";

const JWT = networkToken({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });
const OTHER_JWT = networkToken({ network_id: OTHER_NETWORK_ID, network_name: "othernet", user_id: "user-2" });
const MINUTE = 60 * 1000;
const START = END - 10 * DAY;
const ALARM = "urn-hosted-proxies";
const PURCHASE = "pro_purchase";
// the first tab the extension opens (hosted-proxies-fixtures.ts)
const FIRST_TAB = 101;

type Popup = { watch: HostedProxiesWatch; states: HostedProxiesState[]; last: () => HostedProxiesState };

describe("the Pro step, from the sign-in to Connect", () => {
	let h: BridgeHarness;
	let ui: BrowserUi;
	let api: FakeApi;
	let popups: Popup[];
	let word: Parameters<typeof proxies>[0] | "unread";
	let page: { visibilityState: string; listeners: Array<() => void> };

	const at = (time: number) => vi.setSystemTime(time);
	const purchase = () => h.chrome.getStored(PURCHASE) as { openedAt: number; reportedAt: number } | undefined;
	const codesMade = () => api.callsTo("POST /auth/code-create").length;

	function serve(routes: Record<string, ApiRoute> = {}): void {
		let made = 0;
		api = serveApi({
			"POST /auth/code-login": () => ({ json: { by_jwt: JWT } }),
			"POST /auth/code-create": () => ({ json: { auth_code: `one-use-${++made}` } }),
			...routes,
		});
	}

	// a popup that opens: it hears from the background as it does in the browser
	async function openPopup(readDeadlineMs?: number): Promise<Popup> {
		const states: HostedProxiesState[] = [];
		const watch = watchHostedProxies((state) => states.push(state), readDeadlineMs);
		const popup = {
			watch,
			states,
			last: () => states.at(-1) ?? { view: NO_HOSTED_PROXIES_VIEW, settling: false, opened: false },
		};
		popups.push(popup);
		await settle();
		return popup;
	}
	async function reopen(popup: Popup): Promise<Popup> {
		popup.watch.stop();
		return openPopup();
	}
	const step = (popup: Popup) => popup.last().view.step;
	async function pay(resume = false): Promise<boolean> {
		const opened = await h.bridge.openProForPopup(resume);
		await settle();
		return opened;
	}
	const pageIn = (tabId: number): FakePort =>
		h.connectSender({ url: "https://ur.io/app/offer", origin: "https://ur.io", frameId: 0, tab: { id: tabId } } as never);
	async function tell(state: string, networkId: string = NETWORK_ID): Promise<void> {
		expect((await pageIn(FIRST_TAB).request("PRO_PURCHASE", { networkId, state })).data).toEqual({ status: "ok" });
		await settle();
	}
	async function alarm(): Promise<void> {
		for (const listener of h.chrome.onAlarmListeners) {
			listener({ name: ALARM, scheduledTime: Date.now(), persistAcrossSessions: false });
		}
		await settle();
	}
	const nextRead = () => (h.chrome.alarms.get(ALARM)?.when ?? Number.NaN) - Date.now();

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		at(START);
		h = await createBridgeHarness();
		ui = installBrowserUi(h.chrome);
		announceStorage(h.chrome);
		popups = [];
		word = "pro_required";
		h.api.networkProxyList.mockImplementation(async () => (word === "unread" ? null : proxies(word)));
		h.api.proOffer.mockImplementation(async () => TRIAL_OFFER);
		let next = 1;
		h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
		serve();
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
		// the popup's question reaches the background
		const runtime = h.chrome.chrome.runtime as unknown as { sendMessage: (m: { type?: string }) => Promise<unknown> };
		const { sendMessage } = runtime;
		runtime.sendMessage = async (message) => {
			if (message.type === "PRO_STEP_SHOWN") return h.bridge.proStepShownForPopup();
			return message.type === "HOSTED_PROXIES"
				? new Promise((resolve) => void h.bridge.hostedProxiesForPopup((read) => resolve({ success: true, read })))
				: sendMessage(message);
		};
	});

	afterEach(() => {
		for (const { watch } of popups) watch.stop();
		vi.useRealTimers();
	});

	describe("at a sign-in", () => {
		const signIn = async () => expect(await h.bridge.signInWithCode("typed-code")).toMatchObject({ success: true });

		it("each word of the server: on to Connect, or the step it asks for", async () => {
			for (const [said, name, canSkip] of [
				[undefined, "", false],
				["included", "", false],
				["grace", "grace", true],
				["pro_required", "pro_required", false],
			] as const) {
				await h.bridge.endFromPopup();
				word = said;
				await signIn();

				const popup = await openPopup();

				expect(step(popup), String(said)).toMatchObject({ step: name, canSkip, sells: name !== "" });
				expect(popup.last().settling, String(said)).toBe(false);
				popup.watch.stop();
			}
		});

		it("a new account needs Pro, and is offered the trial or Pro as the server's plan data says", async () => {
			await signIn();
			const popup = await openPopup();
			expect(popup.last().view).toMatchObject({ proRequired: true, offer: TRIAL_OFFER, networkName: "testnet" });

			h.api.proOffer.mockImplementation(async () => PLAIN_OFFER);
			expect((await reopen(popup)).last().view).toMatchObject({ offer: PLAIN_OFFER });
		});

		it("a network whose trial ended is offered one again when the server offers it: nothing here remembers it", async () => {
			await signIn();
			let popup = await openPopup();
			await pay();
			word = "included";
			popup = await reopen(popup);
			expect(popup.last().view).toEqual(NO_HOSTED_PROXIES_VIEW);

			at(START + 9 * DAY);
			word = "pro_required";
			popup = await reopen(popup);
			expect(popup.last().view).toMatchObject({ step: { step: "pro_required", sells: true }, offer: TRIAL_OFFER });
		});

		it("Connect does not show for a moment before the step: the first word is waited for, once", async () => {
			await signIn();
			let answer: () => void = () => {};
			h.api.networkProxyList.mockImplementation(
				() => new Promise((resolve) => (answer = () => resolve(proxies("pro_required")))),
			);
			const popup = await openPopup();
			expect(popup.last()).toMatchObject({ settling: true, view: { step: { step: "" } } });
			answer();
			await settle();
			expect(popup.last()).toMatchObject({ settling: false, view: { step: { step: "pro_required" } } });

			// the next popup opens to what is known, and waits for nothing
			expect((await reopen(popup)).states.some((state) => state.settling)).toBe(false);
		});

		it("a trial counts as Pro: its network is included, and nothing is shown", async () => {
			word = "included";
			await signIn();
			const popup = await openPopup();
			expect(popup.last().view).toEqual(NO_HOSTED_PROXIES_VIEW);
			expect(h.api.proOffer).not.toHaveBeenCalled();
		});
	});

	describe("a plan that could not be read keeps nobody from Connect", () => {
		beforeEach(() => {
			h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
		});

		it("nothing known yet: as without the step, and connecting works", async () => {
			word = "unread";
			const popup = await openPopup();
			expect(popup.last()).toMatchObject({ settling: false, view: NO_HOSTED_PROXIES_VIEW });
			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
		});

		it("a read that does not end is waited for no longer than its deadline", async () => {
			h.api.networkProxyList.mockImplementation(() => new Promise(() => {}));
			const popup = await openPopup(5);
			await new Promise((resolve) => setTimeout(resolve, 20));
			await settle();
			expect(popup.last()).toMatchObject({ settling: false, view: NO_HOSTED_PROXIES_VIEW });
		});

		it("an older word is known: the step can be skipped, and connecting asks the server alone", async () => {
			(await openPopup()).watch.stop();
			word = "unread";
			const popup = await openPopup();
			expect(step(popup)).toMatchObject({ step: "pro_required", canSkip: true });

			popup.watch.skip();
			await settle();
			expect(step(popup).step).toBe("");
			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);

			// a read that comes back is the server's word again
			await h.bridge.disconnectFromPopup();
			word = "pro_required";
			for (const listener of page.listeners) listener();
			await settle();
			expect(step(popup)).toMatchObject({ step: "pro_required", canSkip: false });
		});

		it("a connect the server refuses brings the step back", async () => {
			(await openPopup()).watch.stop();
			word = "unread";
			const popup = await openPopup();
			popup.watch.skip();
			await settle();
			expect(step(popup).step).toBe("");
			popup.watch.refused();
			await settle();
			expect(step(popup)).toMatchObject({ step: "pro_required", canSkip: false });
		});
	});

	describe("already signed in", () => {
		beforeEach(() => {
			h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
		});

		it("the popup shows the same step, with no new sign-in", async () => {
			const popup = await openPopup();
			expect(step(popup)).toMatchObject({ step: "pro_required", sells: true });
			expect(api.calls).toEqual([]);
			expect(h.chrome.getStored("by_jwt")).toBe(JWT);
		});

		it("the grace: Not now is remembered, the notice stays, and its Get Pro shows the step again", async () => {
			word = "grace";
			let popup = await openPopup();
			expect(step(popup).step).toBe("grace");
			popup.watch.skip();
			await settle();
			expect(popup.last().view).toMatchObject({ step: { step: "" }, graceEndTime: END });

			popup = await reopen(popup);
			expect(popup.states.map((state) => state.view.step.step)).not.toContain("grace");
			popup.watch.open();
			await settle();
			expect(popup.last()).toMatchObject({ opened: true, view: { step: { step: "grace", canSkip: true } } });

			// the end of the grace is not skipped by it
			popup.watch.skip();
			await settle();
			word = "pro_required";
			popup = await reopen(popup);
			expect(step(popup)).toMatchObject({ step: "pro_required", canSkip: false });
		});
	});

	describe("the purchase", () => {
		let popup: Popup;

		beforeEach(async () => {
			h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
			popup = await openPopup();
		});

		it("opens ur.io in a tab, with no code and no account in its address, and no second tab for two clicks", async () => {
			await Promise.all([pay(), pay()]);
			expect(ui.tabs).toEqual([PRO_STEP_URL]);
			expect(PRO_STEP_URL).toBe("https://ur.io/app/offer?entry=feature_gate&from=extension");
			expect(codesMade()).toBe(0);
			expect(step(popup)).toMatchObject({ step: "paying", sells: false, asksNotPaid: true });
		});

		// the time passes with the popup open and in view, a second at a time
		async function pass(ms: number): Promise<void> {
			for (let passed = 0; passed < ms; passed += 1000) {
				vi.advanceTimersByTime(1000);
				await settle();
			}
		}

		it("only opened: I haven't paid is there at once and brings the button back, which opens ur.io again", async () => {
			await pay();
			expect(step(popup)).toMatchObject({ step: "paying", sells: false, asksNotPaid: true });
			popup.watch.notPaid();
			await settle();
			expect(step(popup)).toMatchObject({ step: "pro_required", sells: true });
			expect(await pay()).toBe(true);
			expect(ui.tabs).toEqual([PRO_STEP_URL, PRO_STEP_NOT_PAID_URL]);
			expect(purchase()).toMatchObject({ openedAt: START, reportedAt: 0 });
		});

		it("a payment was reported: I haven't paid is there at once and brings the button back, which opens ur.io again", async () => {
			for (const [after, name] of [
				[0, "checking"],
				[10 * MINUTE, "unconfirmed"],
			] as const) {
				at(START);
				await pay();
				await tell("confirming");
				at(START + after);
				popup = await reopen(popup);
				expect(step(popup)).toMatchObject({ step: name, sells: false, asksNotPaid: true });
				const tabs = [...ui.tabs];
				popup.watch.notPaid();
				await settle();
				expect(step(popup), name).toMatchObject({ step: "pro_required", sells: true });
				expect(await pay()).toBe(true);
				expect(ui.tabs, name).toEqual([...tabs, PRO_STEP_NOT_PAID_URL]);
				// a new purchase, of which ur.io said nothing yet
				expect(purchase(), name).toMatchObject({ openedAt: START + after, reportedAt: 0 });
				await forgetProPurchase();
				await settle();
			}
		});

		it("ur.io hears I haven't paid with one tab, and not when it is old or something newer is waited for", async () => {
			expect(PRO_STEP_NOT_PAID_URL).toBe("https://ur.io/app/offer?entry=feature_gate&from=extension&not_paid=1");
			const opened = async (resume = false) => {
				const before = ui.tabs.length;
				await pay(resume);
				return ui.tabs.slice(before);
			};
			const say = async () => {
				popup.watch.notPaid();
				await settle();
			};
			await pay();
			await say();
			// a tab that could not open did not say it
			ui.setWindow(false);
			expect(await opened()).toEqual([]);
			ui.setWindow(true);
			expect(await opened()).toEqual([PRO_STEP_NOT_PAID_URL]);
			await forgetProPurchase();
			expect(await opened()).toEqual([PRO_STEP_URL]);

			// a payment that ur.io reports afterwards is not called unpaid by Continue
			await say();
			await tell("confirming");
			ui.closeTab(100 + ui.tabs.length);
			expect(await opened(true)).toEqual([PRO_STEP_URL]);

			await say();
			at(START + HOUR);
			expect(await opened()).toEqual([PRO_STEP_URL]);
		});

		it("no Pro an hour later: the button is back by itself in a popup that stayed open, in both states", async () => {
			popup.watch.stop();
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START });
			for (const reported of [false, true]) {
				at(START);
				popup = await openPopup();
				await pay();
				if (reported) await tell("confirming");
				at(START + HOUR - 5000);
				await pass(4000);
				expect(step(popup), String(reported)).toMatchObject({ sells: false, asksNotPaid: true });
				await pass(31_000);
				expect(step(popup), String(reported)).toMatchObject({ step: "pro_required", sells: true });
				popup.watch.stop();
			}
		});

		it("a payment that arrives late is not offered a second time by itself, by any popup, for an hour", async () => {
			await pay();
			at(START + 5 * MINUTE);
			await tell("confirming");
			const reportedAt = Date.now();
			for (const [after, name] of [
				[0, "checking"],
				[2 * MINUTE, "unconfirmed"],
				[HOUR - 1, "unconfirmed"],
			] as const) {
				at(reportedAt + after);
				for (const read of ["pro_required", "unread"] as const) {
					word = read;
					popup = await reopen(popup);
					expect(step(popup), `${name} ${read}`).toMatchObject({ step: name, sells: false, asksNotPaid: true });
				}
			}
			// the page that is loaded again does not start the wait over
			await tell("confirming");
			expect(purchase()).toMatchObject({ reportedAt });

			word = "included";
			popup = await reopen(popup);
			expect(popup.last().view).toEqual(NO_HOSTED_PROXIES_VIEW);
			expect(purchase()).toBeUndefined();
			expect(ui.tabs).toEqual([PRO_STEP_URL]);
			expect((await h.bridge.connectFromPopup(undefined)).ok).toBe(true);
		});

		it("Pro is noticed with nobody looking, and with the tab closed: soon at first, then less often", async () => {
			await pay();
			popup.watch.stop();
			expect(nextRead()).toBe(MINUTE);
			at(START + 10 * MINUTE);
			await alarm();
			expect(nextRead()).toBe(5 * MINUTE);
			await tell("confirming");
			expect(nextRead()).toBe(MINUTE);
			at(START + 10 * MINUTE + HOUR - 1);
			await alarm();
			expect(nextRead()).toBe(5 * MINUTE);

			word = "included";
			h.chrome.alarms.delete(ALARM);
			await alarm();
			expect(purchase()).toBeUndefined();
			expect(h.chrome.getStored("hosted_proxies")).toBeUndefined();
			// nothing is waited for: no more reads
			expect(h.chrome.alarms.has(ALARM)).toBe(false);
			// the user did not connect before, so the browser is not connected for them
			expect(h.chrome.ownProxyValue()).toBeNull();
		});

		it("no Pro after the hour, with nobody looking: one last read, and the next popup sells", async () => {
			await pay();
			await tell("confirming");
			popup.watch.stop();
			at(START + HOUR + 4 * MINUTE);
			h.chrome.alarms.delete(ALARM);
			h.api.networkProxyList.mockClear();
			await alarm();
			expect(h.api.networkProxyList).toHaveBeenCalledTimes(1);
			expect(h.chrome.alarms.has(ALARM)).toBe(false);
			expect(step(await openPopup())).toMatchObject({ step: "pro_required", sells: true });
		});

		it("ur.io's word that Pro is on has the plan read at once; the word alone makes nobody Pro", async () => {
			await pay();
			await tell("on");
			expect(step(popup).step).toBe("paying");
			word = "included";
			await tell("on");
			expect(popup.last().view).toEqual(NO_HOSTED_PROXIES_VIEW);
		});

		it("paid on another device: the popup that opens next goes on to Connect", async () => {
			popup.watch.stop();
			word = "included";
			expect((await openPopup()).last().view).toEqual(NO_HOSTED_PROXIES_VIEW);
		});

		it("the tab was closed: the same step the next time, and Continue opens the same page", async () => {
			await pay();
			ui.closeTab(FIRST_TAB);
			popup = await reopen(popup);
			expect(step(popup)).toMatchObject({ step: "paying", sells: false });
			at(START + MINUTE);
			expect(await pay(true)).toBe(true);
			expect(ui.tabs).toEqual([PRO_STEP_URL, PRO_STEP_URL]);
			// the wait goes on from when it began
			expect(purchase()).toMatchObject({ openedAt: START });
		});

		it("Continue brings the open tab back, and opens no other", async () => {
			await pay();
			expect(await pay(true)).toBe(true);
			expect(ui.focused).toEqual([FIRST_TAB]);
			expect(ui.tabs).toEqual([PRO_STEP_URL]);
		});

		it("nothing was paid, by ur.io's word or the user's: the step sells again", async () => {
			await pay();
			await tell("ended");
			expect(step(popup)).toMatchObject({ step: "pro_required", sells: true });

			await pay();
			expect(step(popup).sells).toBe(false);
			popup.watch.notPaid();
			await settle();
			expect(step(popup)).toMatchObject({ step: "pro_required", sells: true });
		});

		it("a tab that could not open is no purchase", async () => {
			ui.setWindow(false);
			expect(await pay()).toBe(false);
			expect(purchase()).toBeUndefined();
			expect(step(popup).sells).toBe(true);
		});

		it("another network's purchase, a word it does not know, and a network that was told nothing change nothing", async () => {
			await tell("confirming", OTHER_NETWORK_ID);
			await tell("later");
			expect(purchase()).toBeUndefined();
			await pay();
			await tell("ended", OTHER_NETWORK_ID);
			expect(step(popup).step).toBe("paying");

			popup.watch.stop();
			await h.bridge.endFromPopup();
			h.chrome.seedStorage({ by_jwt: JWT });
			h.api.networkProxyList.mockClear();
			await tell("confirming");
			expect(purchase()).toBeUndefined();
			expect(h.api.networkProxyList).not.toHaveBeenCalled();
		});

		it("a sign-out ends it: the next account sees none of it", async () => {
			await pay();
			popup.watch.notPaid();
			await settle();
			await tell("confirming");
			popup.watch.stop();
			await h.bridge.endFromPopup();
			expect(purchase()).toBeUndefined();
			expect(h.chrome.getStored("pro_not_paid")).toBeUndefined();
			expect(h.chrome.sessionData.has("pro_tab")).toBe(false);
			expect(h.chrome.alarms.has(ALARM)).toBe(false);
		});
	});

	describe("the welcome offer", () => {
		const ASKED = "welcome_offer_asked";
		// the server's one record for the network, and what checkout does with it
		let record: { end: number; used?: boolean } | null;
		let refuses: boolean;
		let shown: Array<() => void>;

		const issued = () => h.api.issueWelcomeOffer.mock.calls;
		const running = (now: number) => record !== null && !record.used && now < record.end;
		async function show(): Promise<void> {
			shown.push(watchProStepShown());
			await settle();
		}
		function setVisible(visible: boolean): void {
			page.visibilityState = visible ? "visible" : "hidden";
			for (const listener of [...page.listeners]) listener();
		}

		beforeEach(() => {
			record = null;
			refuses = false;
			shown = [];
			h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
			h.api.issueWelcomeOffer.mockImplementation(async () => {
				if (!record && refuses) return { state: "refused", percentOff: 0, expiresAt: 0 };
				record ??= { end: Date.now() + 5 * DAY };
				const state = record.used ? "redeemed" : running(Date.now()) ? "active" : "expired";
				return { state, percentOff: 25, expiresAt: record.end };
			});
			h.api.proOffer.mockImplementation(async (_jwt: string, now: number) =>
				record && running(now) ? welcomeOffer(record.end) : TRIAL_OFFER,
			);
		});

		afterEach(() => {
			for (const stop of shown) stop();
		});

		it("is issued as the step comes into view, once, and shown until the server's end", async () => {
			let popup = await openPopup();
			expect(popup.last().view.offer).toEqual(TRIAL_OFFER);
			await show();
			expect(issued()).toEqual([[JWT, "extension"]]);
			expect(popup.last().view.offer).toEqual(welcomeOffer(START + 5 * DAY));

			// two days later the same offer, with the same end, and no second call
			at(START + 2 * DAY);
			popup = await reopen(popup);
			await show();
			expect(popup.last().view.offer).toEqual(welcomeOffer(START + 5 * DAY));
			expect(issued()).toHaveLength(1);
		});

		it("is not issued by anything less: a popup, a read by the background, a page nobody looks at", async () => {
			const popup = await openPopup();
			await alarm();
			setVisible(false);
			await show();
			expect(issued()).toEqual([]);
			setVisible(true);
			await settle();
			expect(issued()).toHaveLength(1);
			expect(popup.last().view.offer?.percentOff).toBe(25);
		});

		it("is not issued while a purchase is waited for, nor to a network that needs no Pro", async () => {
			const popup = await openPopup();
			await pay();
			await show();
			expect(issued()).toEqual([]);

			await forgetProPurchase();
			word = "included";
			await reopen(popup);
			await show();
			expect(issued()).toEqual([]);
		});

		it("two popups ask once", async () => {
			await openPopup();
			await Promise.all([show(), show()]);
			expect(issued()).toHaveLength(1);
		});

		it("an offer the network was issued elsewhere is shown with its own end", async () => {
			record = { end: START + DAY };
			const popup = await openPopup();
			await show();
			expect(popup.last().view.offer).toEqual(welcomeOffer(START + DAY));
		});

		it("an offer that is over or used is the regular price, for good", async () => {
			for (const over of [{ end: START - DAY }, { end: START + DAY, used: true }]) {
				h.chrome.seedStorage({ [ASKED]: undefined });
				h.api.issueWelcomeOffer.mockClear();
				record = over;
				at(START);
				let popup = await openPopup();
				await show();
				expect(popup.last().view.offer).toEqual(TRIAL_OFFER);
				at(START + 9 * DAY);
				popup = await reopen(popup);
				await show();
				expect(popup.last().view.offer).toEqual(TRIAL_OFFER);
				expect(issued()).toHaveLength(1);
				popup.watch.stop();
			}
		});

		it("refused, by the server's rules or by one that does not know the extension: the regular price, asked again after a day", async () => {
			refuses = true;
			const popup = await openPopup();
			await show();
			expect(popup.last().view.offer).toEqual(TRIAL_OFFER);
			at(START + DAY - 1);
			await show();
			expect(issued()).toHaveLength(1);
			at(START + DAY);
			refuses = false;
			await show();
			expect(issued()).toHaveLength(2);
			expect(popup.last().view.offer).toEqual(welcomeOffer(START + 6 * DAY));
		});

		it("an answer that does not come is the regular price, and the next view asks again", async () => {
			const { issueWelcomeOffer } = h.api;
			for (const lost of [async () => null, async () => Promise.reject(new Error("offline"))]) {
				issueWelcomeOffer.mockImplementationOnce(lost);
				const popup = await openPopup();
				await show();
				expect(step(popup)).toMatchObject({ step: "pro_required", sells: true });
				expect(popup.last().view.offer).toEqual(TRIAL_OFFER);
				popup.watch.stop();
			}
			const popup = await openPopup();
			await show();
			expect(popup.last().view.offer?.percentOff).toBe(25);
		});

		it("ends while the popup is open: the regular price from that moment, with nothing read", async () => {
			record = { end: START + 30 };
			const popup = await openPopup();
			await show();
			expect(popup.last().view.offer).toEqual(welcomeOffer(START + 30));
			const reads = h.api.proOffer.mock.calls.length;
			at(START + 30);
			await new Promise((resolve) => setTimeout(resolve, 60));
			await settle();
			expect(popup.last().view.offer).toEqual(TRIAL_OFFER);
			expect(h.api.proOffer).toHaveBeenCalledTimes(reads);
		});

		it("a price that was asked for before the offer, and comes after it, does not take it back", async () => {
			let older: (offer: typeof TRIAL_OFFER) => void = () => {};
			h.api.proOffer.mockImplementationOnce(() => new Promise((resolve) => (older = resolve)));
			const popup = await openPopup();
			await show();
			expect(popup.last().view.offer).toEqual(welcomeOffer(START + 5 * DAY));
			older(TRIAL_OFFER);
			await settle();
			expect(popup.last().view.offer).toEqual(welcomeOffer(START + 5 * DAY));
		});

		it("ur.io opens once the offer is there, so that it shows the same price, and never waits long for it", async () => {
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START });
			let answer: () => void = () => {};
			h.api.issueWelcomeOffer.mockImplementation(
				() => new Promise((resolve) => (answer = () => resolve({ state: "refused", percentOff: 0, expiresAt: 0 }))),
			);
			await openPopup();
			await show();
			let opened = pay();
			await settle();
			expect(ui.tabs).toEqual([]);
			answer();
			expect(await opened).toBe(true);
			expect(ui.tabs).toEqual([PRO_STEP_URL]);

			await forgetProPurchase();
			h.chrome.seedStorage({ [ASKED]: undefined });
			await show();
			opened = pay();
			await settle();
			expect(ui.tabs).toHaveLength(1);
			vi.advanceTimersByTime(2_000);
			expect(await opened).toBe(true);
			expect(ui.tabs).toHaveLength(2);
		});

		it("the next account asks for its own", async () => {
			const popup = await openPopup();
			await show();
			popup.watch.stop();
			await h.bridge.endFromPopup();
			expect(h.chrome.getStored(ASKED)).toBeUndefined();

			record = null;
			h.chrome.seedStorage({ by_jwt: OTHER_JWT, network_name: "othernet" });
			await openPopup();
			await show();
			expect(issued().map(([jwt]) => jwt)).toEqual([JWT, OTHER_JWT]);
		});

		it("an answer for an account that was left meanwhile is not kept for the next one", async () => {
			let answer: (offer: unknown) => void = () => {};
			h.api.issueWelcomeOffer.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
			(await openPopup()).watch.stop();
			await show();
			h.chrome.seedStorage({ by_jwt: OTHER_JWT, network_name: "othernet" });
			answer({ state: "active", percentOff: 25, expiresAt: START + 5 * DAY });
			await settle();
			expect(h.chrome.getStored(ASKED)).toBeUndefined();
			expect((await openPopup()).last().view.offer).toEqual(TRIAL_OFFER);
		});
	});

	describe("ur.io is signed in to the extension's account", () => {
		const ask = async (tabId: number, haveNetworkId?: string) =>
			(await pageIn(tabId).request("PRO_SIGN_IN", haveNetworkId ? { haveNetworkId } : {})).data;
		const code = { status: "code", authCode: "one-use-1", networkId: NETWORK_ID, networkName: "testnet" };

		beforeEach(async () => {
			h.chrome.seedStorage({ by_jwt: JWT, network_name: "testnet" });
			await openPopup();
			await pay();
		});

		it("the tab it opened gets one one-use code, made with the extension's own sign-in, and no second", async () => {
			expect(await ask(FIRST_TAB)).toEqual(code);
			expect(await ask(FIRST_TAB)).toEqual({ status: "unavailable" });
			expect(api.callsTo("POST /auth/code-create")).toMatchObject([
				{ authorization: `Bearer ${JWT}`, body: { uses: 1, duration_minutes: 5 } },
			]);
			// the code is nowhere in what the extension keeps
			expect(JSON.stringify([...h.chrome.storageData, ...h.chrome.sessionData])).not.toContain("one-use");
		});

		it("two questions at once get one code", async () => {
			const answers = await Promise.all([ask(FIRST_TAB), ask(FIRST_TAB)]);
			expect(answers).toEqual(expect.arrayContaining([code, { status: "unavailable" }]));
			expect(codesMade()).toBe(1);
		});

		it("any other tab gets nothing, whatever it says it is signed in to", async () => {
			for (const have of [undefined, NETWORK_ID, OTHER_NETWORK_ID]) {
				expect(await ask(7, have)).toEqual({ status: "unavailable" });
			}
			expect(codesMade()).toBe(0);
		});

		it("the same account: no code. Another account: a code, for the page to ask which one Pro is for", async () => {
			expect(await ask(FIRST_TAB, NETWORK_ID)).toEqual({
				status: "same_account",
				networkId: NETWORK_ID,
				networkName: "testnet",
			});
			expect(codesMade()).toBe(0);
			expect(await ask(FIRST_TAB, OTHER_NETWORK_ID)).toEqual(code);
		});

		it("too late, or for an extension that changed its account since: nothing", async () => {
			at(START + 10 * MINUTE);
			expect(await ask(FIRST_TAB)).toEqual({ status: "unavailable" });
			at(START);
			h.chrome.seedStorage({ by_jwt: OTHER_JWT });
			expect(await ask(FIRST_TAB)).toEqual({ status: "unavailable" });
			h.chrome.seedStorage({ by_jwt: undefined });
			expect(await ask(FIRST_TAB)).toEqual({ status: "signed_out" });
			expect(codesMade()).toBe(0);
		});

		it("a code that cannot be made leaves the page its own sign-in", async () => {
			for (const route of [
				noAnswer,
				() => ({ json: { error: { message: "too many", auth_code_limit_exceeded: true } } }),
				() => ({ json: {} }),
			] as ApiRoute[]) {
				serve({ "POST /auth/code-create": route });
				await pay();
				expect(await ask(100 + ui.tabs.length)).toEqual({ status: "unavailable" });
			}
		});
	});
});
