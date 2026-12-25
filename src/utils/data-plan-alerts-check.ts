// The background's side of the data and plan alerts (utils/data-plan-alerts.ts):
// the readings the popup's banners show (DATA_PLAN_ALERTS_MESSAGE), and the
// alarm's run, which posts their notifications. Its own module, so the popup
// loads neither the api calls nor the proxy manager.
import { subscriptionBalance, subscriptionWindows, type SubscriptionWindow } from "../bridge/api";
import { notificationsGranted } from "./alerts-permission";
import { parseJwtClaims } from "./jwt-claims";
import { networkToken } from "./network-credential";
import { proxyManager } from "./proxy-manager";
import type { BalanceReading, GetMessage } from "./out-of-balance";
import {
	DATA_LOW_NOTIFICATION_ID,
	NO_ALERTS,
	PRO_ENDING_NOTIFICATION_ID,
	PRO_ENDING_READ_MS,
	STORAGE_KEY_DATA_LOW_NOTIFIED_DAY,
	STORAGE_KEY_PRO_ENDING_NOTIFIED_END,
	STORAGE_KEY_PRO_ENDING_READING,
	clearNotification,
	getDataPlanAlertsEnabled,
	lowDataAlert,
	lowDataNotificationBody,
	proEndingAlert,
	proEndingTitle,
	readProEndFrom,
	utcDay,
	withoutClosedBanners,
	type DataPlanAlerts,
	type ProEnd,
} from "./data-plan-alerts";

// ── the readings ─────────────────────────────────────────────────────────────

type Account = { jwt: string; networkId: string | null; claimsPro: boolean };

// null also when the token is not at hand (utils/network-credential.ts): there
// is nothing to read with until the next sign-in
async function signedInAccount(): Promise<Account | null> {
	const jwt = await networkToken();
	if (!jwt) return null;
	const claims = parseJwtClaims(jwt);
	return {
		jwt,
		networkId: typeof claims?.network_id === "string" ? claims.network_id : null,
		claimsPro: claims?.pro === true,
	};
}

type Balance = { reading: BalanceReading; pro: boolean };

async function readBalance(account: Account): Promise<Balance | null> {
	let reading: BalanceReading | null;
	try {
		reading = await subscriptionBalance(account.jwt);
	} catch {
		reading = null;
	}
	if (!reading) return null;
	// as the out-of-data check does (utils/proxy-health.ts readBalance)
	const pro = reading.pro || account.claimsPro;
	return { reading: { ...reading, pro }, pro };
}

type ProEndReading = { networkId: string | null; readAt: number; end: ProEnd | null };

function parseProEnd(value: unknown): ProEnd | null {
	const end = value as Partial<ProEnd> | null | undefined;
	if (!end || typeof end.endTime !== "number" || typeof end.promptFrom !== "number") return null;
	return {
		endTime: end.endTime,
		promptFrom: end.promptFrom,
		notifies: end.notifies === true,
		renew: end.renew === "manage" ? "manage" : "upgrade",
	};
}

async function storedProEndReading(): Promise<ProEndReading | null> {
	const result = await chrome.storage.local.get(STORAGE_KEY_PRO_ENDING_READING);
	const value = result[STORAGE_KEY_PRO_ENDING_READING] as Partial<ProEndReading> | undefined;
	if (!value || typeof value.readAt !== "number") return null;
	return {
		networkId: typeof value.networkId === "string" ? value.networkId : null,
		readAt: value.readAt,
		end: parseProEnd(value.end),
	};
}

// whether the stored reading is this network's and new enough to use
function readingCurrent(reading: ProEndReading | null, account: Account, now: number): reading is ProEndReading {
	return (
		reading !== null &&
		reading.networkId === account.networkId &&
		reading.readAt <= now &&
		now - reading.readAt < PRO_ENDING_READ_MS
	);
}

// The non-renewing Pro's end: read from the subscription details for a Pro
// network, with the balance's crypto term (a crypto year's renewal is never
// asked for before it ends), null for a free one (with no call), and kept
// either way, so that a free network's background reads no balance while the
// extension is not connected (runDataPlanAlerts). A details read that does
// not come back keeps nothing, so the next check asks again. A read that
// finds the Pro renewed, or its notice not due, takes the notification down.
async function readProEnd(account: Account, balance: Balance, now: number): Promise<ProEnd | null> {
	let end: ProEnd | null = null;
	if (balance.pro) {
		let windows: SubscriptionWindow[] | null;
		try {
			windows = await subscriptionWindows(account.jwt);
		} catch {
			windows = null;
		}
		if (windows === null) return null;
		end = readProEndFrom(windows, balance.reading.cryptoTerm);
	}
	const reading: ProEndReading = { networkId: account.networkId, readAt: now, end };
	await chrome.storage.local.set({ [STORAGE_KEY_PRO_ENDING_READING]: reading });
	if (!proEndingAlert(true, end, now)) await clearNotification(PRO_ENDING_NOTIFICATION_ID);
	return end;
}

// the Pro end as last read, or read now when that reading is old or another
// network's; null whenever the balance says the network is not Pro
async function proEnd(account: Account, balance: Balance, now: number): Promise<ProEnd | null> {
	const stored = await storedProEndReading();
	if (readingCurrent(stored, account, now)) return balance.pro ? stored.end : null;
	return readProEnd(account, balance, now);
}

/**
 * The popup's banners (DATA_PLAN_ALERTS_MESSAGE): read when it opens. Never
 * rejects; what could not be read shows no banner.
 */
export async function dataPlanAlerts(now: number = Date.now()): Promise<DataPlanAlerts> {
	try {
		const account = await signedInAccount();
		if (!account) return NO_ALERTS;
		const balance = await readBalance(account);
		if (!balance) return NO_ALERTS;
		const end = await proEnd(account, balance, now);
		// a crypto Pro's ending gets its banner too; a banner closed today does not show
		return await withoutClosedBanners(
			{ lowData: lowDataAlert(balance.reading), proEnding: proEndingAlert(balance.pro, end, now) },
			now,
		);
	} catch {
		return NO_ALERTS;
	}
}

// ── the notifications ────────────────────────────────────────────────────────

async function mayNotify(): Promise<boolean> {
	if (!chrome.notifications?.create) return false;
	if (!(await getDataPlanAlertsEnabled())) return false;
	return notificationsGranted();
}

async function postNotification(id: string, title: string, message: string): Promise<boolean> {
	try {
		await chrome.notifications.create(id, {
			type: "basic",
			iconUrl: chrome.runtime.getURL("logo.png"),
			title,
			message,
		});
		return true;
	} catch {
		return false;
	}
}

export type DataPlanAlertsDeps = {
	getMessage: GetMessage;
	language: () => string;
	// whether the extension's proxy is set, so the data is being used here
	connected: () => Promise<boolean>;
};

async function proxySet(): Promise<boolean> {
	try {
		const state = await proxyManager.getActualProxyState();
		return state.enabled && state.mode === "fixed";
	} catch {
		return false;
	}
}

// what a run did, for the tests
export type DataPlanAlertsRun = { lowData: "posted" | "shown" | null; proEnding: "posted" | "shown" | null };

/**
 * One run of the background's check (DATA_PLAN_ALERTS_ALARM). Posts the
 * low-data notification at most once a UTC day, and the Pro-ending
 * notification once per end date, where the switch and the browser allow it.
 * Never rejects.
 */
export async function runDataPlanAlerts(
	deps: DataPlanAlertsDeps,
	now: number = Date.now(),
): Promise<DataPlanAlertsRun> {
	const run: DataPlanAlertsRun = { lowData: null, proEnding: null };
	try {
		const account = await signedInAccount();
		if (!account) return run;
		const connected = await deps.connected();
		const proEndDue = !readingCurrent(await storedProEndReading(), account, now);
		// nothing to read: not connected here, and the Pro end read recently
		if (!connected && !proEndDue) {
			await alertProEnding(account, null, now, deps, run);
			return run;
		}
		const balance = await readBalance(account);
		if (!balance) return run;

		if (connected) {
			const low = lowDataAlert(balance.reading);
			if (!low) {
				// the data refreshed or came back: yesterday's notice is over
				await clearNotification(DATA_LOW_NOTIFICATION_ID);
			} else {
				run.lowData = "shown";
				const stored = await chrome.storage.local.get(STORAGE_KEY_DATA_LOW_NOTIFIED_DAY);
				if (stored[STORAGE_KEY_DATA_LOW_NOTIFIED_DAY] !== utcDay(now) && (await mayNotify())) {
					const posted = await postNotification(
						DATA_LOW_NOTIFICATION_ID,
						deps.getMessage("data_low_title"),
						lowDataNotificationBody(deps.getMessage, low, now, deps.language()),
					);
					if (posted) {
						await chrome.storage.local.set({ [STORAGE_KEY_DATA_LOW_NOTIFIED_DAY]: utcDay(now) });
						run.lowData = "posted";
					}
				}
			}
		}

		await alertProEnding(account, balance, now, deps, run);
	} catch {
		// the next run tries again
	}
	return run;
}

// The Pro-ending notification, once per end date. `balance` is this run's,
// or null when it was not read: the kept reading of the Pro end, current then
// (runDataPlanAlerts), decides. Only a notifying store's ending posts one
// (PRO_ENDING_NOTIFYING_STORES; SPEC.md P7): a crypto year's is mailed by the
// server at 14 and 2 days, and the popup's banner shows it.
async function alertProEnding(
	account: Account,
	balance: Balance | null,
	now: number,
	deps: DataPlanAlertsDeps,
	run: DataPlanAlertsRun,
): Promise<void> {
	let end: ProEnd | null;
	if (balance === null) {
		const stored = await storedProEndReading();
		end = readingCurrent(stored, account, now) ? stored.end : null;
	} else {
		end = await proEnd(account, balance, now);
	}
	// an end is only ever read for a Pro network
	const ending = proEndingAlert(true, end, now);
	if (!end || !ending || !end.notifies) {
		// renewed, ended, not due yet, or not a notifying store's: no notification
		await clearNotification(PRO_ENDING_NOTIFICATION_ID);
		if (ending) run.proEnding = "shown";
		return;
	}
	run.proEnding = "shown";
	const stored = await chrome.storage.local.get(STORAGE_KEY_PRO_ENDING_NOTIFIED_END);
	if (stored[STORAGE_KEY_PRO_ENDING_NOTIFIED_END] === ending.endTime || !(await mayNotify())) return;
	const posted = await postNotification(
		PRO_ENDING_NOTIFICATION_ID,
		proEndingTitle(deps.getMessage, ending, deps.language()),
		deps.getMessage("pro_ending_body"),
	);
	if (posted) {
		await chrome.storage.local.set({ [STORAGE_KEY_PRO_ENDING_NOTIFIED_END]: ending.endTime });
		run.proEnding = "posted";
	}
}

/** The background's dependencies: the extension's own strings, language and proxy. */
export function backgroundDataPlanAlertsDeps(getMessage: GetMessage, language: () => string): DataPlanAlertsDeps {
	return { getMessage, language, connected: proxySet };
}
