// Hosted proxies can be part of Pro, and the browser extension runs on one. The
// server decides what a network has and says so beside its proxies (GET
// /network/proxies `plan.hosted_proxies`); the sdk reads the field
// (js/src/utils/hosted_proxies.ts), and nothing here reads a plan of its own:
// - no field: not in force, or an older server. The extension behaves and reads
//   exactly as it does without this file;
// - included: nothing to say;
// - grace: the network keeps its proxy until the server's end time. The popup
//   shows the Pro step once, with that date and "Not now", and a small notice
//   from then on. Connecting and location changes work as always;
// - pro_required: the server refuses the proxy. The popup shows the Pro step in
//   place of Connect.
//
// The Pro step (popup/components/ProStepScreen.tsx) is one and the same right
// after a sign-in and in the popup of a user who is signed in: what Pro gives,
// what it costs in the server's numbers, and one button, which opens ur.io to
// pay (utils/pro-step.ts). When it shows and what it offers is the sdk's
// (js/src/utils/pro_step.ts proStepFor). A plan that could not be read keeps
// nobody from Connect: with nothing kept there is no step, and with an older
// word kept the step can be skipped.
//
// A refused create says the same with the reason "proxy_pro_required". Its
// `reason` alone decides, never client_limit_exceeded or upgrade_required:
// the cap's refusal is answered by giving the install's client back
// (bridge/background.ts giveBackInstallClients), and this one must not be. The
// network's proxy stays on the server for a later upgrade to turn back on, so
// nothing the extension does because of this refusal gives it back, removes
// it or replaces it.
//
// What the extension last read is kept (STORAGE_KEY_HOSTED_PROXIES), for its
// network only, so that a popup opens to it, and a connect that would be
// refused is not started. It is kept, not trusted: a connect asks again first.
//
// ── The proxy the server refuses while the browser is connected ─────────────
//
// A connected browser's traffic waits at the proxy for a provider, and only the
// user's Disconnect takes the proxy off (connect/CODESTYLE.md, "Connected apps
// hold traffic until a provider is available"). That rule is about a wait that
// ends. Here nothing ends it but a purchase, and the browser would be offline
// meanwhile, ur.io's Get Pro included. So this is the one state in which the
// extension takes its proxy off by itself. The choice:
// - Only on the server's own word, read for this network: its proxies list
//   says pro_required, or a create is refused with the reason. A proxy that
//   does not answer, a list that does not come back, and an end time that
//   passed by this computer's clock are not that word: the proxy stays set and
//   the traffic waits, as for any failure.
// - The browser then connects without URnetwork: its own settings apply again,
//   as after a Disconnect, and sites see its real IP address. The extension has
//   no kill switch, and it can hold a browser back only with a proxy that
//   refuses everything, which is the offline browser above.
// - Never silently. The notice during the grace names the date ahead. When the
//   proxy comes off, the toolbar icon shows a "!", with a hover text that offers
//   UR Pro, and the extension opens its own page once in a tab (unless its popup
//   is open and shows it), which offers UR Pro and says that URnetwork is off in
//   this browser and sites see its own IP address. The browser's
//   notifications are no substitute: their permission is optional, and most
//   users never gave it. The badge stays until the page or the popup showed
//   it; a tab that could not open (no window yet) is tried again at the next
//   check.
// - It is undone the same way: once the server no longer says pro_required the
//   extension connects again by itself, through the same client, unless the
//   user disconnected or signed out meanwhile.
import {
	HOSTED_PROXIES_PROMPT_GRACE,
	HOSTED_PROXIES_PROMPT_NONE,
	HOSTED_PROXIES_PROMPT_PRO_REQUIRED,
	hostedProxiesStatusFor,
	hostedProxiesStatusForRefusal,
	proOfferAt,
	proPurchaseFrom,
	proStepFor,
	type HostedProxiesList,
	type HostedProxiesPrompt,
	type ProOffer,
	type ProStep,
} from "@urnetwork/sdk/client";
import { getMessage } from "./i18n";
import { parseJwtClaims } from "./jwt-claims";
import { clearOutOfDataBadge, showOutOfDataBadge } from "./out-of-balance";
import {
	STORAGE_KEY_PRO_PURCHASE,
	STORAGE_KEY_PRO_STEP_NOT_NOW,
	forgetProStep,
	keptProPurchase,
	proPurchaseReadDelay,
} from "./pro-step";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// what the server last said about the signed-in network (KeptHostedProxies);
// absent for nothing to say
export const STORAGE_KEY_HOSTED_PROXIES = "hosted_proxies";
// the extension took its proxy off because the server refuses it
// (HostedProxiesEnded), until it connects again or the user disconnects
export const STORAGE_KEY_HOSTED_PROXIES_ENDED = "hosted_proxies_ended";
// the UTC day the user closed the grace notice on
export const STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY = "hosted_proxies_grace_closed_day";
// the network whose popup waited once for the server's first word
// (utils/use-hosted-proxies.ts)
export const STORAGE_KEY_HOSTED_PROXIES_ASKED = "hosted_proxies_asked";

// the popup asks the background to read the server's word now (background/index.ts)
export const HOSTED_PROXIES_MESSAGE = "HOSTED_PROXIES";
// the background asks an open popup whether it shows that the proxy is off
export const HOSTED_PROXIES_ENDED_MESSAGE = "HOSTED_PROXIES_ENDED";
// the background connected again by itself: `view` is the proxy as it stands
export const PROXY_RESUMED_MESSAGE = "PROXY_RESUMED";

// the background's own reads while the proxy is off for this, or a purchase is
// waited for
export const HOSTED_PROXIES_ALARM = "urn-hosted-proxies";

// a connect the server refuses, as the popup and the page get it. The popup
// shows its own translated screen for the code.
export const HOSTED_PROXIES_REFUSAL = {
	code: "proxy_pro_required",
	message: "Connect this browser with UR Pro.",
} as const;

// What the server says: endTime, ms, goes with the grace prompt, else 0
export type HostedProxiesReading = { prompt: HostedProxiesPrompt; endTime: number };

export const PRO_REQUIRED_READING: HostedProxiesReading = {
	prompt: HOSTED_PROXIES_PROMPT_PRO_REQUIRED,
	endTime: 0,
};

export type KeptHostedProxies = HostedProxiesReading & {
	networkId: string;
	// what a year of Pro costs the network and the trial it starts with, as the
	// server last said (bridge/api.ts proOffer); null when it is not known
	offer: ProOffer | null;
};

export type HostedProxiesEnded = {
	networkId: string;
	// when the proxy came off, ms
	at: number;
	// the extension's page was opened to say so
	opened: boolean;
	// the page or the popup said so
	seen: boolean;
};

/** The network a token is for; null for no token, or one that names none. */
export function networkIdOf(jwt: unknown): string | null {
	if (typeof jwt !== "string" || jwt === "") return null;
	const networkId = parseJwtClaims(jwt)?.network_id;
	return typeof networkId === "string" && networkId !== "" ? networkId : null;
}

/** Whether auth-client's error is the refusal of a hosted proxy that needs Pro: its reason alone. */
export function isProRequiredRefusal(error: { reason?: string | null } | null | undefined): boolean {
	return hostedProxiesStatusForRefusal(error).prompt === HOSTED_PROXIES_PROMPT_PRO_REQUIRED;
}

/** Whether the server refuses the network a hosted proxy. */
export function isProRequired(reading: HostedProxiesReading | null | undefined): boolean {
	return reading?.prompt === HOSTED_PROXIES_PROMPT_PRO_REQUIRED;
}

/**
 * Whether a connect should ask the server first: it said that the network needs
 * Pro, or the end time it sent has passed by this computer's clock. A question,
 * not an answer: the clock can be wrong, and the network can have Pro by now.
 */
export function hostedProxiesInQuestion(reading: HostedProxiesReading | null, now: number): boolean {
	if (!reading) return false;
	return isProRequired(reading) || (reading.prompt === HOSTED_PROXIES_PROMPT_GRACE && reading.endTime <= now);
}

// ── what the server last said ────────────────────────────────────────────────

const OFFER_BUTTONS: readonly unknown[] = [
	"start_free_trial",
	"get_pro",
	"offer_cta_start_trial_percent_off",
] satisfies ProOffer["buttonKey"][];

function parseOffer(value: unknown): ProOffer | null {
	const offer = value as Partial<ProOffer> | null | undefined;
	return typeof offer === "object" &&
		offer !== null &&
		typeof offer.yearlyPrice === "number" &&
		typeof offer.firstYearPrice === "number" &&
		typeof offer.percentOff === "number" &&
		typeof offer.offerEndTime === "number" &&
		typeof offer.trialDays === "number" &&
		typeof offer.currency === "string" &&
		typeof offer.termsKey === "string" &&
		typeof offer.noteKey === "string" &&
		OFFER_BUTTONS.includes(offer.buttonKey)
		? (offer as ProOffer)
		: null;
}

function parseKept(value: unknown, networkId: string | null): KeptHostedProxies | null {
	const kept = value as Partial<KeptHostedProxies> | null | undefined;
	if (!networkId || !kept || typeof kept !== "object" || kept.networkId !== networkId) return null;
	if (kept.prompt !== HOSTED_PROXIES_PROMPT_GRACE && kept.prompt !== HOSTED_PROXIES_PROMPT_PRO_REQUIRED) return null;
	return {
		networkId,
		prompt: kept.prompt,
		endTime: typeof kept.endTime === "number" && 0 < kept.endTime ? kept.endTime : 0,
		offer: parseOffer(kept.offer),
	};
}

/** What the server last said about `networkId`; null for nothing to say, or another network's. */
export async function keptHostedProxies(networkId: string | null): Promise<KeptHostedProxies | null> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_HOSTED_PROXIES);
	return parseKept(stored[STORAGE_KEY_HOSTED_PROXIES], networkId);
}

/**
 * Keeps what the server said about `networkId`, unless the extension signed in
 * to another network while it was asked. Nothing to say removes what was kept,
 * and ends a purchase that was waited for: the network has what it paid for.
 * `offer` undefined keeps what is known of the price.
 */
export async function keepHostedProxies(
	networkId: string | null,
	reading: HostedProxiesReading,
	offer?: ProOffer | null,
): Promise<void> {
	const ends = [STORAGE_KEY_HOSTED_PROXIES, STORAGE_KEY_PRO_PURCHASE, STORAGE_KEY_PRO_STEP_NOT_NOW];
	const stored = await chrome.storage.local.get(["by_jwt", ...ends]);
	if (!networkId || networkIdOf(stored["by_jwt"]) !== networkId) return;
	if (reading.prompt === HOSTED_PROXIES_PROMPT_NONE) {
		if (ends.some((key) => stored[key] !== undefined)) {
			await chrome.storage.local.remove(ends);
		}
		return;
	}
	const before = parseKept(stored[STORAGE_KEY_HOSTED_PROXIES], networkId);
	const kept: KeptHostedProxies = {
		networkId,
		prompt: reading.prompt,
		endTime: reading.endTime,
		offer: offer === undefined ? (before?.offer ?? null) : offer,
	};
	await chrome.storage.local.set({ [STORAGE_KEY_HOSTED_PROXIES]: kept });
}

/** Keeps what a proxies list read with `jwt` says about its network, and returns it. */
export async function noteHostedProxies(jwt: string, list: HostedProxiesList): Promise<HostedProxiesReading> {
	const { prompt, endTime } = hostedProxiesStatusFor(list);
	const reading: HostedProxiesReading = { prompt, endTime };
	await keepHostedProxies(networkIdOf(jwt), reading);
	return reading;
}

// ── the proxy came off ───────────────────────────────────────────────────────

function parseEnded(value: unknown): HostedProxiesEnded | null {
	const ended = value as Partial<HostedProxiesEnded> | null | undefined;
	if (!ended || typeof ended !== "object" || typeof ended.networkId !== "string" || ended.networkId === "") return null;
	return {
		networkId: ended.networkId,
		at: typeof ended.at === "number" ? ended.at : 0,
		opened: ended.opened === true,
		seen: ended.seen === true,
	};
}

/** The extension took the proxy off because the server refuses it, and has not connected since; null otherwise. */
export async function hostedProxiesEnded(): Promise<HostedProxiesEnded | null> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_HOSTED_PROXIES_ENDED);
	return parseEnded(stored[STORAGE_KEY_HOSTED_PROXIES_ENDED]);
}

/** Writes down that the proxy comes off now, before it does: a worker that stops midway still says so. */
export async function startHostedProxiesEnded(networkId: string | null, now: number): Promise<void> {
	if (!networkId) return;
	const ended: HostedProxiesEnded = { networkId, at: now, opened: false, seen: false };
	await chrome.storage.local.set({ [STORAGE_KEY_HOSTED_PROXIES_ENDED]: ended });
	await scheduleHostedProxiesRead(now);
}

/** It is over: connected again, or the user disconnected or signed out. */
export async function clearHostedProxiesEnded(): Promise<void> {
	if (!(await hostedProxiesEnded())) return;
	await chrome.storage.local.remove(STORAGE_KEY_HOSTED_PROXIES_ENDED);
	await chrome.alarms.clear(HOSTED_PROXIES_ALARM);
	await clearOutOfDataBadge();
	await showIconTitle("");
	// a purchase that is still waited for keeps its own reads
	await scheduleHostedProxiesRead();
}

/** Everything kept here belongs to the identity that is ending. */
export async function forgetHostedProxies(): Promise<void> {
	await forgetProStep();
	await clearHostedProxiesEnded();
	await chrome.alarms.clear(HOSTED_PROXIES_ALARM);
	await chrome.storage.local.remove([
		STORAGE_KEY_HOSTED_PROXIES,
		STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY,
		STORAGE_KEY_HOSTED_PROXIES_ASKED,
	]);
}

/**
 * Sets the next read of the server's word: while the proxy is off for it, for
 * an upgrade this browser does not hear of (bought in an app), every hour of the
 * first day, then once a day; and while a purchase is waited for, sooner
 * (utils/pro-step.ts proPurchaseReadDelay). A popup that opens, and ur.io after a
 * purchase, have it read at once. No alarm when neither holds.
 */
export async function scheduleHostedProxiesRead(now: number = Date.now()): Promise<void> {
	const { by_jwt: jwt } = await chrome.storage.local.get("by_jwt");
	const [ended, purchase] = await Promise.all([hostedProxiesEnded(), keptProPurchase(networkIdOf(jwt), now)]);
	const delays: number[] = [];
	if (ended) delays.push(now - ended.at < DAY_MS ? HOUR_MS : DAY_MS);
	if (purchase) delays.push(proPurchaseReadDelay(purchase, now));
	if (delays.length === 0) return;
	await chrome.alarms.create(HOSTED_PROXIES_ALARM, { when: now + Math.min(...delays) });
}

// an open popup answers whether it shows it, which it then marks as seen
async function shownByOpenPopup(): Promise<boolean> {
	try {
		const answer = (await chrome.runtime.sendMessage({ type: HOSTED_PROXIES_ENDED_MESSAGE })) as
			| { shown?: unknown }
			| undefined;
		return answer?.shown === true;
	} catch {
		// no popup is open
		return false;
	}
}

// the extension's own page, the popup's, in a tab. chrome.tabs.create needs no
// permission.
async function openExtensionPage(): Promise<boolean> {
	const page = chrome.runtime.getManifest().action?.default_popup;
	if (!page || !chrome.tabs?.create) return false;
	try {
		await chrome.tabs.create({ url: chrome.runtime.getURL(page) });
		return true;
	} catch {
		// no window to open it in
		return false;
	}
}

// what the toolbar icon says when the pointer is on it, with the badge: "!" alone
// does not say what a click offers. "" is the extension's name again, in Chrome
// and in Firefox.
async function showIconTitle(title: string): Promise<void> {
	if (!chrome.action?.setTitle) return;
	try {
		await chrome.action.setTitle({ title });
	} catch {
		// no toolbar icon: the page and the popup still say it
	}
}

async function tellOnce(): Promise<void> {
	const ended = await hostedProxiesEnded();
	if (!ended || ended.seen) return;
	// every time, so a browser restart that dropped the badge gets it back
	await showOutOfDataBadge();
	await showIconTitle(getMessage("extension_icon_get_ur_pro"));
	if (ended.opened || (await shownByOpenPopup()) || !(await openExtensionPage())) return;
	// read again: the page can have marked it seen, or a connect ended it
	const now = await hostedProxiesEnded();
	if (now) {
		await chrome.storage.local.set({ [STORAGE_KEY_HOSTED_PROXIES_ENDED]: { ...now, opened: true } });
	}
}

let telling: Promise<void> | null = null;

/**
 * Says that the proxy came off and the browser connects directly, until the
 * page or the popup showed it: the toolbar badge, and once the extension's page
 * in a tab. Nothing when the proxy is not off for it.
 */
export function tellHostedProxiesEnded(): Promise<void> {
	if (!telling) {
		telling = tellOnce().finally(() => {
			telling = null;
		});
	}
	return telling;
}

/** The page or the popup shows it: the badge and its hover text go. */
export async function hostedProxiesEndedSeen(): Promise<void> {
	const ended = await hostedProxiesEnded();
	if (!ended || ended.seen) return;
	await chrome.storage.local.set({ [STORAGE_KEY_HOSTED_PROXIES_ENDED]: { ...ended, seen: true } });
	await clearOutOfDataBadge();
	await showIconTitle("");
}

// ── the popup ────────────────────────────────────────────────────────────────

export type HostedProxiesView = {
	// the Pro step as it stands (sdk js/src/utils/pro_step.ts); its `step` is ""
	// for none
	step: ProStep;
	// the server refuses the network a hosted proxy
	proRequired: boolean;
	// the extension took the proxy off for it, so the browser connects directly
	ended: boolean;
	// what a year of Pro costs now, null when it is not known: with the welcome
	// offer until its end, and at the regular price from then on
	offer: ProOffer | null;
	// until when the network's proxy works without Pro, ms; 0 for no such date
	endTime: number;
	// the same for the small notice; null for no notice
	graceEndTime: number | null;
	// the network this is about, and its name for the user; "" for none
	networkId: string;
	networkName: string;
};

// what the popup knows beside what is kept
export type HostedProxiesPopupState = {
	// its newest read of the plan failed, or takes too long
	readFailed: boolean;
	// the user chose "Not now" where that is not kept: a step that could be
	// skipped only because the plan could not be read
	skipped: boolean;
};

export const NO_PRO_STEP: ProStep = proStepFor({
	status: null,
	readFailed: false,
	purchase: null,
	notNow: false,
	now: 0,
});

export const NO_HOSTED_PROXIES_VIEW: HostedProxiesView = {
	step: NO_PRO_STEP,
	proRequired: false,
	ended: false,
	offer: null,
	endTime: 0,
	graceEndTime: null,
	networkId: "",
	networkName: "",
};

// a UTC day, as the data and plan banners count them
function utcDay(now: number): number {
	return Math.floor(now / DAY_MS);
}

/** What the popup shows, from what is kept: no read of the server. */
export async function hostedProxiesView(
	now: number = Date.now(),
	{ readFailed, skipped }: HostedProxiesPopupState = { readFailed: false, skipped: false },
): Promise<HostedProxiesView> {
	const stored = await chrome.storage.local.get([
		"by_jwt",
		"network_name",
		STORAGE_KEY_HOSTED_PROXIES,
		STORAGE_KEY_HOSTED_PROXIES_ENDED,
		STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY,
		STORAGE_KEY_PRO_PURCHASE,
		STORAGE_KEY_PRO_STEP_NOT_NOW,
	]);
	const jwt = stored["by_jwt"];
	const networkId = networkIdOf(jwt);
	const kept = parseKept(stored[STORAGE_KEY_HOSTED_PROXIES], networkId);
	if (!networkId || !kept) return NO_HOSTED_PROXIES_VIEW;
	const proRequired = isProRequired(kept);
	const ended = parseEnded(stored[STORAGE_KEY_HOSTED_PROXIES_ENDED]);
	const claimedName = parseJwtClaims(jwt as string)?.network_name;
	const networkName = typeof claimedName === "string" ? claimedName : stored["network_name"];
	// a date that has passed is not said: the server says what holds now
	const endTime = !proRequired && now < kept.endTime ? kept.endTime : 0;
	const closed = stored[STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY] === utcDay(now);
	return {
		step: proStepFor({
			// a grace whose date has passed says nothing until the server does
			status: proRequired || 0 < endTime ? { prompt: kept.prompt } : null,
			readFailed,
			purchase: proPurchaseFrom(stored[STORAGE_KEY_PRO_PURCHASE], networkId, now),
			notNow: skipped || (!proRequired && stored[STORAGE_KEY_PRO_STEP_NOT_NOW] === networkId),
			now,
		}),
		proRequired,
		ended: proRequired && ended?.networkId === networkId,
		offer: kept.offer && proOfferAt(kept.offer, now),
		endTime,
		graceEndTime: 0 < endTime && !closed ? endTime : null,
		networkId,
		networkName: typeof networkName === "string" ? networkName : "",
	};
}

/** The user closed the grace notice: not shown for the rest of the UTC day. */
export async function closeGraceNotice(now: number = Date.now()): Promise<void> {
	await chrome.storage.local.set({ [STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY]: utcDay(now) });
}
