// Data and plan alerts (owner, 2026-12-15; monetize SPEC.md D4): a banner in
// the popup, and a browser notification only where the browser already lets
// the extension post one.
// - Low data, free accounts only: no more than 20% of the day's starting
//   balance is left (and the account is not out of data yet, which the
//   out-of-data alert says: utils/out-of-balance.ts). The banner's Get Pro
//   opens the same Pro offer as running out does (utils/out-of-data-offer.ts),
//   and issues the welcome offer first if the network was never issued one.
// - Pro ending, a year of Pro that will not renew by itself only: every store
//   billing the network has auto-renew off or ends at its period (crypto, USDC
//   on Solana, a gift, a manual grant, a Stripe subscription set to cancel, a
//   gamma deposit with auto-renew off), from 14 days before the last of them
//   ends. A monthly window or a store's free trial is never "Your year of
//   Pro", and a crypto year's renewal is never asked for before its paid term
//   ends (SPEC.md P6, P8). Its Renew opens ur.io's Manage subscription for a
//   Stripe, App Store or Google Play subscription (resumed there, never bought
//   twice), else ur.io's Get Pro (P9).
// Each banner has a close that lasts the rest of the UTC day (P10).
//
// The notifications need the optional notifications permission, which only
// the popup's Turn on alerts asks for (utils/alerts-permission.ts); nothing
// here asks for it. Each alert posts at most one: low data once a UTC day
// (the free data refreshes at 00:00 UTC), Pro ending once per end date, at
// the first check within its 14 days, and only for a gift, manual, store or
// gamma window (a crypto year's ending is mailed by the server; P7). The
// popup's "Data and plan alerts" switch (on unless the user turns it off)
// stops both notifications, and never the banners. A sign-out takes both
// down and forgets what they were posted for (P12).
//
// The background checks on an alarm of its own (background/index.ts,
// DATA_PLAN_ALERTS_ALARM; utils/data-plan-alerts-check.ts): the balance only
// while the extension's proxy is set, since that is when the data is being
// used here, and the Pro end at most every PRO_ENDING_READ_MS, with the
// subscription details read only for a Pro network. The popup asks the
// background for both banners when it opens (DATA_PLAN_ALERTS_MESSAGE): a
// fresh balance, and the Pro end as last read unless that is older than
// PRO_ENDING_READ_MS.
//
// This module is what the popup and the background share; it calls no api.
import type { SubscriptionWindow } from "../bridge/api";
import {
	countdownLabel,
	fillPlaceholders,
	isOutOfData,
	type BalanceReading,
	type CryptoTermReading,
	type GetMessage,
} from "./out-of-balance";

// at most this share of the day's starting balance left is low
export const LOW_DATA_FRACTION = 0.2;

const DAY_MS = 24 * 60 * 60 * 1000;
// the Pro-ending banner shows from this long before Pro ends
export const PRO_ENDING_LEAD_MS = 14 * DAY_MS;
// the subscription details are read again once the last reading is this old
export const PRO_ENDING_READ_MS = 12 * 60 * 60 * 1000;

export const DATA_PLAN_ALERTS_ALARM = "data-plan-alerts";
// the alarm's period: a free day's last 20% can go in well under an hour of
// video, and each run while connected is one balance read
export const DATA_PLAN_ALERTS_PERIOD_MINUTES = 15;

export const DATA_PLAN_ALERTS_MESSAGE = "DATA_PLAN_ALERTS";

// the popup's switch; absent means on
export const STORAGE_KEY_DATA_PLAN_ALERTS_ENABLED = "data_plan_alerts_enabled";
// the UTC day (days since the epoch) the low-data notification was posted on
export const STORAGE_KEY_DATA_LOW_NOTIFIED_DAY = "data_low_notified_day";
// the Pro end (ms) the Pro-ending notification was posted for
export const STORAGE_KEY_PRO_ENDING_NOTIFIED_END = "pro_ending_notified_end";
// the last reading of the Pro end: { networkId, readAt, end: ProEnd | null }
export const STORAGE_KEY_PRO_ENDING_READING = "pro_ending_reading";
// the UTC day each banner was closed on: closed for the rest of that day
export const STORAGE_KEY_DATA_LOW_CLOSED_DAY = "data_low_closed_day";
export const STORAGE_KEY_PRO_ENDING_CLOSED_DAY = "pro_ending_closed_day";

// ur.io's Manage subscription, where a store's subscription with auto-renew
// off is resumed in its store
export const MANAGE_SUBSCRIPTION_URL = "https://ur.io/app/subscription";

export const DATA_LOW_NOTIFICATION_ID = "urnetwork-data-low";
export const PRO_ENDING_NOTIFICATION_ID = "urnetwork-pro-ending";

export type LowDataAlert = { remainingByteCount: number };
// what Renew opens: the store's subscription to resume ("manage"), or a new
// year of Pro ("upgrade")
export type ProEndingRenew = "manage" | "upgrade";
export type ProEndingAlert = { endTime: number; renew: ProEndingRenew };
// A non-renewing Pro's end as the subscription details and the balance tell it
export type ProEnd = {
	endTime: number;
	// the first moment its renewal may be asked for, ms
	promptFrom: number;
	// it may post the notification (PRO_ENDING_NOTIFYING_STORES)
	notifies: boolean;
	renew: ProEndingRenew;
};
export type DataPlanAlerts = { lowData: LowDataAlert | null; proEnding: ProEndingAlert | null };

export const NO_ALERTS: DataPlanAlerts = { lowData: null, proEnding: null };

// ── the decisions ────────────────────────────────────────────────────────────

/**
 * Low data: a free account with no more than LOW_DATA_FRACTION of the day's
 * starting balance left, and not out of data yet. The remaining data is the
 * balance's available bytes, the count that runs out (isOutOfData).
 */
export function lowDataAlert(reading: BalanceReading | null): LowDataAlert | null {
	if (!reading || reading.pro) return null;
	const start = reading.startBalanceByteCount ?? 0;
	if (!(0 < start) || isOutOfData(reading)) return null;
	if (LOW_DATA_FRACTION * start < reading.balanceByteCount) return null;
	return { remainingByteCount: reading.balanceByteCount };
}

// An App Store family member's Pro rides on the organizer's subscription,
// which the member is not billed for: it renews with it
const FAMILY_STORES: readonly string[] = ["apple_family"];

const storeOf = (entry: SubscriptionWindow): string => entry.store.trim().toLowerCase();

/**
 * Whether a window bills again by itself: a family member's always; a store
 * set to cancel at its period never; else as auto_renew says, and an unknown
 * answer (a store lookup that failed) renews, for every store (SPEC.md P5).
 */
export function windowRenews(entry: SubscriptionWindow): boolean {
	if (FAMILY_STORES.includes(storeOf(entry))) return true;
	if (entry.cancelAtPeriodEnd) return false;
	return entry.autoRenew !== false;
}

/**
 * When a year of Pro that will not renew by itself ends, ms, or null: some
 * store will bill again, a store's answer is not known (auto_renew null), a
 * window is in a store's free trial, a window cannot be read, nothing is
 * listed, or the window that ends last is monthly (the banner says "Your year
 * of Pro"; SPEC.md P6).
 */
export function nonRenewingProEnd(windows: SubscriptionWindow[] | null): number | null {
	if (!windows || windows.length === 0) return null;
	let end = 0;
	for (const entry of windows) {
		if (!Number.isFinite(entry.endTime)) return null;
		if (windowRenews(entry) || entry.trial) return null;
		end = Math.max(end, entry.endTime);
	}
	const ending = windows.filter((entry) => entry.endTime === end);
	if (ending.some((entry) => entry.cadence === "monthly")) return null;
	return end;
}

/**
 * The markets a crypto Pro is paid in (the server's
 * model.SubscriptionOneTimeCryptoMarkets), as /subscription/details names
 * their windows' store: a crypto year's renewal is never asked for before
 * its paid term ends (proEndPromptFrom), and its ending posts no
 * notification (PRO_ENDING_NOTIFYING_STORES).
 */
export const CRYPTO_PRO_STORES: readonly string[] = ["solana", "monero", "zcash", "bittensor", "bitcoin", "ethereum"];

export function isCryptoProStore(store: string): boolean {
	return CRYPTO_PRO_STORES.includes(store.trim().toLowerCase());
}

/**
 * Whether the Pro that ends at endTime (nonRenewingProEnd) is a crypto Pro:
 * every window that ends then is paid in crypto. A gift, manual window or
 * store subscription that ends then, or later, is not.
 */
export function proEndPaidInCrypto(windows: SubscriptionWindow[] | null, endTime: number): boolean {
	const ending = (windows ?? []).filter((entry) => entry.endTime === endTime);
	return 0 < ending.length && ending.every((entry) => isCryptoProStore(entry.store));
}

/**
 * The stores whose Pro ending posts the one notification (SPEC.md P7): a
 * gift, a manual grant, and a store subscription with auto-renew off (Google
 * Play, the App Store, a card, a gamma deposit). A crypto year never (its
 * renewal notice is never a system notification, and the server mails it at
 * 14 and 2 days: ZCASH-CONTRACT.md §6.2), nor x402, nor a store no one has
 * decided on. The banner shows either way.
 */
export const PRO_ENDING_NOTIFYING_STORES: readonly string[] = ["gift", "manual", "google", "apple", "stripe", "gamma"];

/** Whether the Pro that ends at endTime may post the notification: a window that ends then is a notifying store's. */
export function proEndNotifies(windows: SubscriptionWindow[] | null, endTime: number): boolean {
	return (windows ?? []).some(
		(entry) => entry.endTime === endTime && PRO_ENDING_NOTIFYING_STORES.includes(storeOf(entry)),
	);
}

// the stores that bill again unless told not to: their subscription is
// resumed where it is managed, never bought a second time
const MANAGED_STORES: readonly string[] = ["stripe", "apple", "google"];

/** What Renew opens (SPEC.md P9): Manage subscription when a window is a Stripe, App Store or Google Play subscription, else Get Pro. */
export function proEndRenew(windows: SubscriptionWindow[] | null): ProEndingRenew {
	return (windows ?? []).some((entry) => MANAGED_STORES.includes(storeOf(entry))) ? "manage" : "upgrade";
}

// a crypto term's grace end and a window's end_time name the same moment
const SAME_END_MS = 60_000;

/**
 * The first moment the renewal of the Pro ending at endTime may be asked
 * for: 14 days before it, and never before a crypto year's paid term ends
 * (the balance's crypto_term; SPEC.md P8). Null for a crypto year whose term
 * the balance does not give: no crypto prompt then.
 */
export function proEndPromptFrom(
	windows: SubscriptionWindow[] | null,
	endTime: number,
	cryptoTerm: CryptoTermReading | null | undefined,
): number | null {
	const lead = endTime - PRO_ENDING_LEAD_MS;
	if (cryptoTerm && Math.abs(cryptoTerm.graceEndTime - endTime) < SAME_END_MS) {
		return Math.max(lead, cryptoTerm.termEndTime);
	}
	return proEndPaidInCrypto(windows, endTime) ? null : lead;
}

/** The non-renewing Pro's end with what its alert needs, or null (nonRenewingProEnd, proEndPromptFrom). */
export function readProEndFrom(
	windows: SubscriptionWindow[] | null,
	cryptoTerm: CryptoTermReading | null | undefined,
): ProEnd | null {
	const endTime = nonRenewingProEnd(windows);
	if (endTime === null) return null;
	const promptFrom = proEndPromptFrom(windows, endTime, cryptoTerm);
	if (promptFrom === null) return null;
	return { endTime, promptFrom, notifies: proEndNotifies(windows, endTime), renew: proEndRenew(windows) };
}

/** Pro ending: from its prompt time (14 days before, or a crypto term's end) until the end. */
export function proEndingAlert(pro: boolean, end: ProEnd | null, now: number): ProEndingAlert | null {
	if (!pro || end === null) return null;
	if (now < end.promptFrom || end.endTime <= now) return null;
	return { endTime: end.endTime, renew: end.renew };
}

/** Where Renew goes. */
export function proEndingRenewUrl(alert: ProEndingAlert, getProUrl: string): string {
	return alert.renew === "manage" ? MANAGE_SUBSCRIPTION_URL : getProUrl;
}

/** The UTC day of `now`, days since the epoch: "once a day" and "the day" everywhere (SPEC.md P10). */
export function utcDay(now: number): number {
	return Math.floor(now / DAY_MS);
}

// ── the words ────────────────────────────────────────────────────────────────

// Western digits in every language, as the countdown's are (the store's
// duration strings take plain numbers) and as ur.io's Arabic keeps them
function numberLocale(language: string): string[] {
	return [`${language}-u-nu-latn`, "en"];
}

/** A byte count as the apps show a balance: GiB above 1 GiB, else MiB, else KiB. */
export function formatByteCount(bytes: number, language: string): string {
	const units: Array<[number, string]> = [
		[1024 * 1024 * 1024, "GiB"],
		[1024 * 1024, "MiB"],
	];
	const count = Math.max(0, bytes);
	for (const [size, unit] of units) {
		if (size <= count) {
			const value = count / size;
			const number = new Intl.NumberFormat(numberLocale(language), {
				maximumFractionDigits: value < 10 ? 1 : 0,
			}).format(value);
			return `${number} ${unit}`;
		}
	}
	const number = new Intl.NumberFormat(numberLocale(language), { maximumFractionDigits: 0 }).format(count / 1024);
	return `${number} KiB`;
}

/** A date in the reader's language and time zone, the medium style, no time ("Dec 29, 2026"; SPEC.md P16). */
export function formatEndDate(time: number, language: string): string {
	return new Intl.DateTimeFormat(numberLocale(language), { dateStyle: "medium" }).format(new Date(time));
}

/** The banner's body, with its Get Pro line: "1.2 GiB left. Free data refreshes in 5h 12m. UR Pro adds 10 TiB a month." */
export function lowDataBody(getMessage: GetMessage, alert: LowDataAlert, now: number, language: string): string {
	return fillPlaceholders(getMessage("data_low_body"), {
		remaining: formatByteCount(alert.remainingByteCount, language),
		time: countdownLabel(getMessage, now),
	});
}

/**
 * The notification's body, the balance and the refresh only: "1.2 GiB left.
 * Free data refreshes in 5h 12m." Get Pro is the banner's, in the popup
 * (owner decision 12, 2026-12-16).
 */
export function lowDataNotificationBody(
	getMessage: GetMessage,
	alert: LowDataAlert,
	now: number,
	language: string,
): string {
	return fillPlaceholders(getMessage("data_low_notification_body"), {
		remaining: formatByteCount(alert.remainingByteCount, language),
		time: countdownLabel(getMessage, now),
	});
}

/** "Your year of Pro ends Dec 29, 2026" */
export function proEndingTitle(getMessage: GetMessage, alert: ProEndingAlert, language: string): string {
	return fillPlaceholders(getMessage("pro_ending_title"), { date: formatEndDate(alert.endTime, language) });
}

// ── the setting ──────────────────────────────────────────────────────────────

/** Whether the alerts may post notifications: on unless the user turned them off. */
export async function getDataPlanAlertsEnabled(): Promise<boolean> {
	const result = await chrome.storage.local.get(STORAGE_KEY_DATA_PLAN_ALERTS_ENABLED);
	return result[STORAGE_KEY_DATA_PLAN_ALERTS_ENABLED] !== false;
}

export async function setDataPlanAlertsEnabled(enabled: boolean): Promise<void> {
	await chrome.storage.local.set({ [STORAGE_KEY_DATA_PLAN_ALERTS_ENABLED]: enabled });
	if (!enabled) {
		// what is on screen goes with the switch
		await clearNotification(DATA_LOW_NOTIFICATION_ID);
		await clearNotification(PRO_ENDING_NOTIFICATION_ID);
	}
}

// ── the banners' close ───────────────────────────────────────────────────────

export type DataPlanBanner = "lowData" | "proEnding";

const CLOSED_DAY_KEYS: Record<DataPlanBanner, string> = {
	lowData: STORAGE_KEY_DATA_LOW_CLOSED_DAY,
	proEnding: STORAGE_KEY_PRO_ENDING_CLOSED_DAY,
};

/** Closes a banner for the rest of the UTC day, kept across restarts (SPEC.md P10). */
export async function closeDataPlanBanner(banner: DataPlanBanner, now: number = Date.now()): Promise<void> {
	await chrome.storage.local.set({ [CLOSED_DAY_KEYS[banner]]: utcDay(now) });
}

/** The banners, less the ones closed today. */
export async function withoutClosedBanners(alerts: DataPlanAlerts, now: number): Promise<DataPlanAlerts> {
	const stored = await chrome.storage.local.get(Object.values(CLOSED_DAY_KEYS));
	const today = utcDay(now);
	return {
		lowData: stored[CLOSED_DAY_KEYS.lowData] === today ? null : alerts.lowData,
		proEnding: stored[CLOSED_DAY_KEYS.proEnding] === today ? null : alerts.proEnding,
	};
}

// ── sign-out ─────────────────────────────────────────────────────────────────

/**
 * At sign-out (bridge/background.ts): both notifications go, and what they
 * were posted for, the Pro end read and the banners' close are forgotten. The
 * switch stays as the user set it (SPEC.md P12, P13).
 */
export async function resetDataPlanAlerts(): Promise<void> {
	await clearNotification(DATA_LOW_NOTIFICATION_ID);
	await clearNotification(PRO_ENDING_NOTIFICATION_ID);
	await chrome.storage.local.remove([
		STORAGE_KEY_DATA_LOW_NOTIFIED_DAY,
		STORAGE_KEY_PRO_ENDING_NOTIFIED_END,
		STORAGE_KEY_PRO_ENDING_READING,
		STORAGE_KEY_DATA_LOW_CLOSED_DAY,
		STORAGE_KEY_PRO_ENDING_CLOSED_DAY,
	]);
}

/** The banners as the background answered them; none for an answer that is not one. */
export function parseDataPlanAlerts(value: unknown): DataPlanAlerts {
	const answer = (value ?? {}) as { lowData?: unknown; proEnding?: unknown };
	const low = answer.lowData as Partial<LowDataAlert> | null | undefined;
	const ending = answer.proEnding as Partial<ProEndingAlert> | null | undefined;
	return {
		lowData:
			low && typeof low.remainingByteCount === "number" && Number.isFinite(low.remainingByteCount)
				? { remainingByteCount: low.remainingByteCount }
				: null,
		proEnding:
			ending && typeof ending.endTime === "number" && Number.isFinite(ending.endTime)
				? { endTime: ending.endTime, renew: ending.renew === "manage" ? "manage" : "upgrade" }
				: null,
	};
}

// a posted notification, taken down
export async function clearNotification(id: string): Promise<void> {
	if (!chrome.notifications?.clear) return;
	try {
		await chrome.notifications.clear(id);
	} catch {
		// nothing posted, or the permission went
	}
}
