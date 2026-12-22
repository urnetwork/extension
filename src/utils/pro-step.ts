// The Pro step's purchase (utils/hosted-proxies.ts shows the step; what it says
// when is the sdk's, js/src/utils/pro_step.ts). The extension sells nothing
// itself: its button opens ur.io in a tab, and the payment happens there.
//
// - What is waited for is kept (STORAGE_KEY_PRO_PURCHASE), for its network
//   only, so a popup that closed as the tab opened, or that opens again after
//   the tab was closed, shows the same step. While it is kept, for an hour at
//   most, the step does not sell a second time by itself. The user's "I haven't
//   paid" ends it at any time, whatever ur.io said: nobody is kept from paying.
// - ur.io says over the page bridge what becomes of it (bridge/background.ts
//   PRO_PURCHASE). That is a hint, for what the popup says and when the plan is
//   read again; only the server's plan makes the network Pro.
// - The tab signs in to the extension's account without the user, by a
//   one-use sign-in code the page asks for over the bridge (PRO_SIGN_IN). The
//   code goes only to the tab this extension opened for it, once, and is never
//   in an address, which web servers log and browsers remember. The tab's id is
//   kept in session storage: a browser that restarted gives the id to another.
//
// The step offers the welcome offer, the one a network has in every app and on
// ur.io: the server issues it once, for a few days, and never again. So its time
// starts with the step in the user's view, and with nothing less: not with a
// popup that opens to something else, a read by the background, the small
// notice, or a page in a tab nobody looks at. The step says that it is in view
// (watchProStepShown), and the background issues the offer from there and reads
// the price again (bridge/background.ts proStepShownForPopup). A network that
// was issued the offer elsewhere is answered that one, with its own end.
// Checkout applies it by itself.
import {
	PRO_PURCHASE_WAIT_MILLIS,
	proPurchaseFrom,
	proPurchaseReported,
	proPurchaseStarted,
	type ProPurchase,
} from "@urnetwork/sdk/client";
import { GET_PRO_URL } from "./out-of-balance";

const MINUTE_MS = 60 * 1000;

/**
 * ur.io's Get Pro as the Pro step opens it. `entry` is the paywall entry point
 * the page reports (the sdk's feature_gate; utils/get-pro-link.ts has the
 * others). `from` tells it that this extension waits for the purchase, so it
 * asks over the page bridge which account it is for.
 */
export const PRO_STEP_URL = `${GET_PRO_URL}?entry=feature_gate&from=extension`;

/**
 * The same after the user said "I haven't paid": ur.io remembers a checkout too,
 * and would report it here again as one that is being confirmed. With this it
 * ends it instead.
 */
export const PRO_STEP_NOT_PAID_URL = `${PRO_STEP_URL}&not_paid=1`;

/** ur.io's page of the free apps, which cover the whole device without Pro. */
export const FREE_APP_URL = "https://ur.io/install";

// the purchase ur.io was opened for (the sdk's ProPurchase)
export const STORAGE_KEY_PRO_PURCHASE = "pro_purchase";
// the user said "I haven't paid", until ur.io is opened with it (NotPaid)
export const STORAGE_KEY_PRO_NOT_PAID = "pro_not_paid";
// the network whose user chose "Not now" while its proxy still works
export const STORAGE_KEY_PRO_STEP_NOT_NOW = "pro_step_not_now";
// session storage: the tab opened for the purchase (ProTab)
export const STORAGE_KEY_PRO_TAB = "pro_tab";
// what the server answered when the step asked for the welcome offer
// (WelcomeOfferAsked)
export const STORAGE_KEY_WELCOME_OFFER_ASKED = "welcome_offer_asked";

// the popup's button: open ur.io to pay, or bring its tab back (`resume`)
export const OPEN_PRO_MESSAGE = "OPEN_PRO";
// the popup's word that the step is in the user's view with something to sell
export const PRO_STEP_SHOWN_MESSAGE = "PRO_STEP_SHOWN";

// where the welcome offer is issued, for the server's record
export const PRO_STEP_OFFER_SURFACE = "extension";

// a refused offer is asked for again after this: the rules on the server can
// change, and the calls from one address are limited
const WELCOME_OFFER_ASK_AGAIN_MS = 24 * 60 * MINUTE_MS;

// how long after it opened the tab may ask for its sign-in code
export const PRO_TAB_SIGN_IN_MS = 10 * MINUTE_MS;

type ProTab = {
	tabId: number;
	networkId: string;
	openedAt: number;
	// it was given a sign-in code
	signedIn: boolean;
};

// ── the purchase ─────────────────────────────────────────────────────────────

/** The purchase `networkId` waits for; null for none, or one whose time has passed. */
export async function keptProPurchase(networkId: string | null, now: number): Promise<ProPurchase | null> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_PRO_PURCHASE);
	return proPurchaseFrom(stored[STORAGE_KEY_PRO_PURCHASE], networkId ?? "", now);
}

/** Nothing is waited for any more: Pro arrived, or nothing was paid. */
export async function forgetProPurchase(): Promise<void> {
	await chrome.storage.local.remove(STORAGE_KEY_PRO_PURCHASE);
}

type NotPaid = { networkId: string; at: number };

/** The user's "I haven't paid": the step sells again, and ur.io hears it with the next tab. */
export async function sayNotPaid(networkId: string, now: number): Promise<void> {
	const said: NotPaid = { networkId, at: now };
	await chrome.storage.local.set({ [STORAGE_KEY_PRO_NOT_PAID]: said });
	await forgetProPurchase();
}

// ur.io remembers a checkout no longer than the step waits, so an older word is
// about nothing
async function saidNotPaid(networkId: string, now: number): Promise<boolean> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_PRO_NOT_PAID);
	const said = stored[STORAGE_KEY_PRO_NOT_PAID] as Partial<NotPaid> | null | undefined;
	return (
		typeof said === "object" &&
		said !== null &&
		said.networkId === networkId &&
		typeof said.at === "number" &&
		Math.abs(now - said.at) < PRO_PURCHASE_WAIT_MILLIS
	);
}

/** ur.io says that a payment of `paidNetworkId` is being confirmed. Another network's changes nothing. */
export async function reportProPurchase(networkId: string, paidNetworkId: string, now: number): Promise<void> {
	const before = await keptProPurchase(networkId, now);
	const purchase = proPurchaseReported(before, networkId, paidNetworkId, now);
	if (purchase && purchase !== before) {
		await chrome.storage.local.set({ [STORAGE_KEY_PRO_PURCHASE]: purchase });
	}
}

/**
 * How long until the background reads the plan again by itself for a purchase
 * that is waited for: a payment usually shows within minutes, and ur.io's word
 * and an open popup have the plan read at once. The last of these reads comes
 * after the wait, so the step sells again on the server's newest word.
 */
export function proPurchaseReadDelay(purchase: ProPurchase, now: number): number {
	const waited = now - Math.max(purchase.openedAt, purchase.reportedAt);
	return waited < 10 * MINUTE_MS ? MINUTE_MS : 5 * MINUTE_MS;
}

// ── the welcome offer ────────────────────────────────────────────────────────

type WelcomeOfferAsked = {
	networkId: string;
	// when the server refused it, ms; 0 for a network that has its offer,
	// running or over: there is no other to ask for
	refusedAt: number;
};

/** Whether the step in view asks the server for `networkId`'s welcome offer. */
export async function asksForWelcomeOffer(networkId: string, now: number): Promise<boolean> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_WELCOME_OFFER_ASKED);
	const asked = stored[STORAGE_KEY_WELCOME_OFFER_ASKED] as Partial<WelcomeOfferAsked> | null | undefined;
	if (typeof asked !== "object" || asked === null || asked.networkId !== networkId) return true;
	if (typeof asked.refusedAt !== "number") return true;
	// a clock that was set back asks again
	return asked.refusedAt !== 0 && WELCOME_OFFER_ASK_AGAIN_MS <= Math.abs(now - asked.refusedAt);
}

/** The server answered for `networkId`: it has its offer, or was `refused` one. */
export async function noteWelcomeOfferAsked(networkId: string, refused: boolean, now: number): Promise<void> {
	const asked: WelcomeOfferAsked = { networkId, refusedAt: refused ? now : 0 };
	await chrome.storage.local.set({ [STORAGE_KEY_WELCOME_OFFER_ASKED]: asked });
}

/**
 * The popup's side, for as long as the step shows with something to sell: tells
 * the background each time it is in the user's view. Returns its end.
 */
export function watchProStepShown(): () => void {
	const tell = () => {
		if (document.visibilityState !== "visible") return;
		chrome.runtime.sendMessage({ type: PRO_STEP_SHOWN_MESSAGE }).catch(() => {});
	};
	document.addEventListener("visibilitychange", tell);
	tell();
	return () => document.removeEventListener("visibilitychange", tell);
}

// ── "Not now" ────────────────────────────────────────────────────────────────

/** "Not now", while the network's proxy still works: the small notice stays. */
export async function skipProStep(networkId: string): Promise<void> {
	await chrome.storage.local.set({ [STORAGE_KEY_PRO_STEP_NOT_NOW]: networkId });
}

/** The user asked for the step again. */
export async function showProStepAgain(): Promise<void> {
	await chrome.storage.local.remove(STORAGE_KEY_PRO_STEP_NOT_NOW);
}

// ── the tab ──────────────────────────────────────────────────────────────────

// one change of the tab at a time: a page that asks while its tab is still
// being written down waits for that, and two questions get one code
let tabWork: Promise<unknown> = Promise.resolve();

function withTab<T>(work: () => Promise<T>): Promise<T> {
	const next = tabWork.then(work, work);
	tabWork = next.catch(() => {});
	return next;
}

function isProTab(value: unknown): value is ProTab {
	const tab = value as Partial<ProTab> | null | undefined;
	return (
		typeof tab === "object" &&
		tab !== null &&
		typeof tab.tabId === "number" &&
		typeof tab.networkId === "string" &&
		typeof tab.openedAt === "number"
	);
}

async function readTab(): Promise<ProTab | null> {
	const stored = await chrome.storage.session.get(STORAGE_KEY_PRO_TAB);
	const tab = stored[STORAGE_KEY_PRO_TAB];
	return isProTab(tab) ? tab : null;
}

async function forgetTab(): Promise<void> {
	await chrome.storage.session.remove(STORAGE_KEY_PRO_TAB);
}

// chrome.tabs.update and chrome.windows.update need no permission. False when
// the tab is gone.
async function bringBack(tabId: number): Promise<boolean> {
	try {
		const tab = await chrome.tabs.update(tabId, { active: true });
		if (!tab) return false;
		if (typeof tab.windowId === "number") {
			await chrome.windows?.update(tab.windowId, { focused: true }).catch(() => {});
		}
		return true;
	} catch {
		return false;
	}
}

async function openTab(networkId: string, resume: boolean, now: number): Promise<boolean> {
	const kept = await readTab();
	if (resume && kept?.networkId === networkId && (await bringBack(kept.tabId))) return true;
	const before = await keptProPurchase(networkId, now);
	// written down first: a popup that closes as the tab opens shows it when it
	// opens again. One that is waited for already keeps its time and what ur.io
	// said of it
	if (!before) {
		await chrome.storage.local.set({ [STORAGE_KEY_PRO_PURCHASE]: proPurchaseStarted(networkId, now) });
	}
	// a purchase that is waited for is newer than the user's word
	const url = !before && (await saidNotPaid(networkId, now)) ? PRO_STEP_NOT_PAID_URL : PRO_STEP_URL;
	let tabId: number | undefined;
	try {
		({ id: tabId } = await chrome.tabs.create({ url }));
	} catch {
		// no window to open it in: nothing was opened, so nothing is waited for
		if (!before) await forgetProPurchase();
		return false;
	}
	// said once: from here on a checkout is a new one
	await chrome.storage.local.remove(STORAGE_KEY_PRO_NOT_PAID);
	await showProStepAgain();
	if (typeof tabId === "number") {
		const tab: ProTab = { tabId, networkId, openedAt: now, signedIn: false };
		await chrome.storage.session.set({ [STORAGE_KEY_PRO_TAB]: tab });
	} else {
		await forgetTab();
	}
	return true;
}

let opening: Promise<boolean> | null = null;

/**
 * Opens ur.io in a tab for `networkId` to pay, and waits for the purchase from
 * then on. `resume` brings back the tab that is open for it, if it still is.
 * Two clicks open one tab. Resolves to whether a tab shows it.
 */
export function openProTab(networkId: string, resume: boolean, now: number): Promise<boolean> {
	if (!opening) {
		opening = withTab(() => openTab(networkId, resume, now)).finally(() => {
			opening = null;
		});
	}
	return opening;
}

/** Whether `tabId` is the tab opened for `networkId`'s purchase, and still may ask to be signed in. */
export function isProTabOf(tabId: number | undefined, networkId: string, now: number): Promise<boolean> {
	return withTab(async () => {
		const tab = await readTab();
		return tab !== null && tab.tabId === tabId && tab.networkId === networkId && now - tab.openedAt < PRO_TAB_SIGN_IN_MS;
	});
}

/** Takes the one sign-in the tab has: true once for each tab that was opened. */
export function takeProTabSignIn(tabId: number | undefined, networkId: string, now: number): Promise<boolean> {
	return withTab(async () => {
		const tab = await readTab();
		if (!tab || tab.signedIn || tab.tabId !== tabId || tab.networkId !== networkId) return false;
		if (PRO_TAB_SIGN_IN_MS <= now - tab.openedAt) return false;
		await chrome.storage.session.set({ [STORAGE_KEY_PRO_TAB]: { ...tab, signedIn: true } });
		return true;
	});
}

/**
 * A tab was closed. The purchase is still waited for: the user may have paid
 * before ur.io could say so.
 */
export function proTabClosed(tabId: number): Promise<void> {
	return withTab(async () => {
		if ((await readTab())?.tabId === tabId) await forgetTab();
	});
}

/** Everything kept here belongs to the identity that is ending. */
export async function forgetProStep(): Promise<void> {
	await chrome.storage.local.remove([
		STORAGE_KEY_PRO_PURCHASE,
		STORAGE_KEY_PRO_NOT_PAID,
		STORAGE_KEY_PRO_STEP_NOT_NOW,
		STORAGE_KEY_WELCOME_OFFER_ASKED,
	]);
	await withTab(forgetTab);
}
