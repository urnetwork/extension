// The Pro step's purchase (utils/hosted-proxies.ts shows the step; what it says
// when is the sdk's, js/src/utils/pro_step.ts). The extension sells nothing
// itself: its button opens ur.io in a tab, and the payment happens there.
//
// - What is waited for is kept (STORAGE_KEY_PRO_PURCHASE), for its network
//   only, so a popup that closed as the tab opened, or that opens again after
//   the tab was closed, shows the same step. While it is kept the step does
//   not sell a second time.
// - ur.io says over the page bridge what becomes of it (bridge/background.ts
//   PRO_PURCHASE). That is a hint, for what the popup says and when the plan is
//   read again; only the server's plan makes the network Pro.
// - The tab signs in to the extension's account without the user, by a
//   one-use sign-in code the page asks for over the bridge (PRO_SIGN_IN). The
//   code goes only to the tab this extension opened for it, once, and is never
//   in an address, which web servers log and browsers remember. The tab's id is
//   kept in session storage: a browser that restarted gives the id to another.
import {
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

/** ur.io's page of the free apps, which cover the whole device without Pro. */
export const FREE_APP_URL = "https://ur.io/install";

// the purchase ur.io was opened for (the sdk's ProPurchase)
export const STORAGE_KEY_PRO_PURCHASE = "pro_purchase";
// the network whose user chose "Not now" while its proxy still works
export const STORAGE_KEY_PRO_STEP_NOT_NOW = "pro_step_not_now";
// session storage: the tab opened for the purchase (ProTab)
export const STORAGE_KEY_PRO_TAB = "pro_tab";

// the popup's button: open ur.io to pay, or bring its tab back (`resume`)
export const OPEN_PRO_MESSAGE = "OPEN_PRO";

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
 * and an open popup have the plan read at once.
 */
export function proPurchaseReadDelay(purchase: ProPurchase, now: number): number {
	const waited = now - Math.max(purchase.openedAt, purchase.reportedAt);
	if (waited < 10 * MINUTE_MS) return MINUTE_MS;
	return waited < 60 * MINUTE_MS ? 5 * MINUTE_MS : 60 * MINUTE_MS;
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
	let tabId: number | undefined;
	try {
		({ id: tabId } = await chrome.tabs.create({ url: PRO_STEP_URL }));
	} catch {
		// no window to open it in: nothing was opened, so nothing is waited for
		if (!before) await forgetProPurchase();
		return false;
	}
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
	await chrome.storage.local.remove([STORAGE_KEY_PRO_PURCHASE, STORAGE_KEY_PRO_STEP_NOT_NOW]);
	await withTab(forgetTab);
}
