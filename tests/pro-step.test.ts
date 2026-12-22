// The Pro step from the sign-in to Connect, through the real bridge
// (src/bridge/background.ts), the popup's watch (src/utils/use-hosted-proxies.ts)
// and the purchase that is waited for (src/utils/pro-step.ts); how it is drawn is
// in tests/popup-connect-screen.test.ts, and when it sells in the sdk's
// test/pro_step.test.ts. The rules that matter most:
// - a plan that could not be read keeps nobody from Connect;
// - a payment that arrives late never leads to a second purchase;
// - the extension's sign-in is given to the tab it opened itself, once, and to
//   no other page.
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
	type BrowserUi,
} from "./hosted-proxies-fixtures";
import { watchHostedProxies, type HostedProxiesState, type HostedProxiesWatch } from "../src/utils/use-hosted-proxies";
import { NO_HOSTED_PROXIES_VIEW } from "../src/utils/hosted-proxies";
import { PRO_STEP_URL, forgetProPurchase } from "../src/utils/pro-step";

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
		runtime.sendMessage = (message) =>
			message.type === "HOSTED_PROXIES"
				? new Promise((resolve) => void h.bridge.hostedProxiesForPopup((read) => resolve({ success: true, read })))
				: sendMessage(message);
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

		it("a payment that arrives late is never offered a second time, by any popup, until Pro is seen", async () => {
			await pay();
			at(START + 5 * MINUTE);
			await tell("confirming");
			const reportedAt = Date.now();
			for (const [after, name] of [
				[0, "checking"],
				[2 * MINUTE, "unconfirmed"],
				[HOUR, "unconfirmed"],
				[23 * HOUR, "unconfirmed"],
			] as const) {
				at(reportedAt + after);
				for (const read of ["pro_required", "unread"] as const) {
					word = read;
					popup = await reopen(popup);
					expect(step(popup), `${name} ${read}`).toMatchObject({ step: name, sells: false, asksNotPaid: false });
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
			at(START + 3 * HOUR);
			await alarm();
			expect(nextRead()).toBe(HOUR);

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
			await forgetProPurchase();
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
			popup.watch.stop();
			await h.bridge.endFromPopup();
			expect(purchase()).toBeUndefined();
			expect(h.chrome.sessionData.has("pro_tab")).toBe(false);
			expect(h.chrome.alarms.has(ALARM)).toBe(false);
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
