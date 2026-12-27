import { useCallback, useEffect, useState } from "react";
import {
	DATA_PLAN_ALERTS_MESSAGE,
	NO_ALERTS,
	getDataPlanAlertsEnabled,
	parseDataPlanAlerts,
	setDataPlanAlertsEnabled,
	type DataPlanAlerts,
} from "./data-plan-alerts";
import {
	OUT_OF_DATA_OFFER_MESSAGE,
	PLAIN_PRO_OFFER,
	parseOutOfDataOffer,
	type OutOfDataOffer,
} from "./out-of-data-offer";
import { BUY_DATA_URL } from "./out-of-balance";
import { GET_PRO_OUT_OF_DATA_URL } from "./get-pro-link";
import { toggleSetting, type SettingToggleState } from "./setting-toggle";

// The popup's side of the data and plan alerts (utils/data-plan-alerts.ts) and
// of the out-of-data Pro offer (utils/out-of-data-offer.ts). The background
// reads and issues; the popup asks it.

// how long the out-of-data alert waits for the offer before it offers the
// regular trial (an answer that comes later still replaces it)
export const OFFER_WAIT_MS = 4_000;

// how long the low-data banner's Get Pro waits for the offer to be issued
// before it opens ur.io regardless: the one offer wait of every app (SPEC.md
// P2), inside the 5 s a click's user activation lasts in Chrome and Firefox,
// so the tab still opens
export const OFFER_ISSUE_CAP_MS = OFFER_WAIT_MS;

// how long Pro's Buy data waits for the disconnect before it opens ur.io
// regardless (inside the same 5 s of user activation). The apps wait up to
// 10 s for a tunnel to come down; releasing the browser's proxy setting is
// immediate, so 3 s is ample (SPEC.md P3, a recorded difference).
export const DISCONNECT_CAP_MS = 3_000;

function send(message: Record<string, unknown>): Promise<unknown> {
	try {
		return chrome.runtime.sendMessage(message);
	} catch (err) {
		return Promise.reject(err);
	}
}

/** The low-data and Pro-ending banners, read once when the popup opens; none until then. */
export function useDataPlanAlerts(): DataPlanAlerts {
	const [alerts, setAlerts] = useState<DataPlanAlerts>(NO_ALERTS);
	useEffect(() => {
		let cancelled = false;
		send({ type: DATA_PLAN_ALERTS_MESSAGE }).then(
			(answer) => {
				if (!cancelled) setAlerts(parseDataPlanAlerts(answer));
			},
			() => {},
		);
		return () => {
			cancelled = true;
		};
	}, []);
	return alerts;
}

/**
 * Asks the background for the out-of-data Pro offer, which issues the welcome
 * offer if the network was never issued one. Resolves plain Pro when the
 * background does not answer with one.
 */
export function requestOutOfDataOffer(): Promise<OutOfDataOffer> {
	return send({ type: OUT_OF_DATA_OFFER_MESSAGE }).then(parseOutOfDataOffer, () => PLAIN_PRO_OFFER);
}

function openInNewTab(url: string): void {
	window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * The low-data banner's Get Pro: asks the background to issue the welcome
 * offer (if the network was never issued one), waits for its answer for at
 * most `capMs`, then opens ur.io's Get Pro, marked out_of_data (utils/
 * get-pro-link.ts), so that its first visit shows an offer issued now. The
 * background finishes the call if the cap passes first.
 */
export async function openProOfferAfterIssue(
	capMs: number = OFFER_ISSUE_CAP_MS,
	open: (url: string) => void = openInNewTab,
): Promise<void> {
	await settledWithin(requestOutOfDataOffer(), capMs);
	open(GET_PRO_OUT_OF_DATA_URL);
}

/**
 * Pro's Buy data while the extension's proxy holds the browser's traffic at
 * the data limit (owner, 2026-12-15, monetize SPEC.md "D3 addendum"): ur.io
 * does not load through the held proxy, and is never let past it, so Buy data
 * says so (`noted`, which shows out_of_data_buy_data_disconnect_note; SPEC.md
 * P4), disconnects, waits for that for at most `capMs`, then opens ur.io's
 * data packs. A disconnect that fails still opens the page.
 */
export async function openBuyDataAfterDisconnect(
	disconnect: () => Promise<void>,
	capMs: number = DISCONNECT_CAP_MS,
	open: (url: string) => void = openInNewTab,
	noted: () => void = () => {},
): Promise<void> {
	noted();
	let disconnected: Promise<void>;
	try {
		disconnected = disconnect();
	} catch (err) {
		disconnected = Promise.reject(err);
	}
	await settledWithin(disconnected, capMs);
	open(BUY_DATA_URL);
}

// resolves when `work` settles, or after `capMs`, whichever comes first
function settledWithin(work: Promise<unknown>, capMs: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, capMs);
		const settled = () => {
			clearTimeout(timer);
			resolve();
		};
		work.then(settled, settled);
	});
}

/**
 * The Pro offer while `active` (a free account's out-of-data alert shows):
 * null until the background first answers, plain Pro if it has not after
 * OFFER_WAIT_MS. Asked again each time the alert comes back, which keeps the
 * last answer until the new one.
 */
export function useOutOfDataOffer(active: boolean): OutOfDataOffer | null {
	const [offer, setOffer] = useState<OutOfDataOffer | null>(null);
	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		const timeout = setTimeout(() => {
			if (!cancelled) setOffer((current) => current ?? PLAIN_PRO_OFFER);
		}, OFFER_WAIT_MS);
		void requestOutOfDataOffer().then((answer) => {
			if (!cancelled) setOffer(answer);
		});
		return () => {
			cancelled = true;
			clearTimeout(timeout);
		};
	}, [active]);
	return active ? offer : null;
}

/** The "Data and plan alerts" switch: unread (null) until the stored value is read. */
export function useDataPlanAlertsSetting(): { setting: SettingToggleState; toggle: () => void } {
	const [setting, setSetting] = useState<SettingToggleState>({ value: null, saving: false, failed: false });
	useEffect(() => {
		let cancelled = false;
		getDataPlanAlertsEnabled().then(
			(enabled) => {
				if (!cancelled) setSetting((state) => (state.saving ? state : { ...state, value: enabled }));
			},
			// unreadable: as stored by default, on
			() => {
				if (!cancelled) setSetting((state) => (state.saving ? state : { ...state, value: true }));
			},
		);
		return () => {
			cancelled = true;
		};
	}, []);
	const toggle = useCallback(() => {
		void toggleSetting(
			setting,
			async (enabled) => {
				await setDataPlanAlertsEnabled(enabled);
				return true;
			},
			setSetting,
		);
	}, [setting]);
	return { setting, toggle };
}
