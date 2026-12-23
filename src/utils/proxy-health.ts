// The background's health check of the install's one proxy. background/index.ts
// asks for it every minute and on every proxy error the browser reports
// (requestHealthCheck). It fetches a url through the browser's proxy
// settings, so a failure means the proxy is not carrying traffic.
//
// One check runs at a time: a request while one runs shares its outcome. A
// failure counts at most once every failureSpacingMs, and a proxy error that
// arrives within that time of a counted failure starts no check, so a burst of
// proxy errors in an outage (each page's requests, and the probe's own) counts
// once, and the run of failures keeps the one-minute schedule: three failures
// in a row take about two minutes, as the alarm alone does. No check runs while
// the computer sleeps or the browser is closed, so a failure from before that
// is not in a row with the next one (failureRunMs): the run starts over. The
// times are the computer's, so one that is set back does not hold a count up.
//
// A run of failures never takes the proxy off
// (connect/CODESTYLE.md, "Connected apps hold traffic until a provider is
// available", owner 2026-12-16). A connected browser keeps the proxy set, and
// its traffic waits at the proxy until a check passes or the user presses
// Disconnect. At failuresBeforeUnreachable failures in a row the checks report
// the proxy unreachable: the popup shows that the browser is waiting for a
// provider (utils/connection-manager.ts "waiting"), and the client is marked
// failed, so the next connect asks the server whether it still has it
// (bridge/background.ts savedClientRemoved). The checks go on every minute,
// and the first that passes ends the report.
//
// This replaces the kill switch's decision (owner, 2026-10-02: off by
// default), and the extension has no kill switch any more (owner, 2026-12-16).
// Off, the extension took the proxy off after three failures and the browser
// went direct ("fell_back"); on, the proxy stayed set. On Firefox, off
// also let each request fail over to direct, so there the probe read healthy
// and only a kill switch that was on saw the failures. Now Firefox's listener
// has no direct fallback either (utils/proxy-manager.ts), and its probe sees
// the failures as Chromium's does.
//
// Out of balance is not a failure of the proxy (owner, 2026-11-11). A failed
// probe reads the account balance (bridge/api.ts subscriptionBalance), and
// with no data left the check starts an out-of-balance episode: the proxy
// stays set, as it does for any failure, the popup shows the out-of-data
// alert rather than the wait for a provider, the toolbar icon a "!", and one
// browser notification is posted once the browser allows it: the user turned
// alerts on in the popup (utils/alerts-permission.ts), before the episode or
// during it. A permission taken back during the episode lets a later grant
// post it anew (utils/out-of-balance.ts). An episode that starts within 10
// minutes of the last one ending posts no new notification
// (the sdk's quiet time, owner 2026-12-04): near the end of the data, episodes
// come and go, and the badge and the popup show each one. Each day's new run
// out still notifies. The episode ends with a passing check, a balance that
// has data again, a connect or a disconnect; while it lasts, a balance that
// does not come back keeps it.
//
// A connect from the popup is not Connected until its first check passes
// (checkAfterConnect, extension#27): setting the proxy does not mean it carries
// traffic yet. That check probes for up to connectCheckTimeoutMs; the popup
// shows Connecting until a probe passes. One that finds no answer in that
// time is a failed run like any other: out of data starts an episode, and
// otherwise it counts one failure, and the proxy stays set with the report
// "unanswered", which the popup shows as waiting for a provider, until a check
// passes. The run of failures goes on from there to "unreachable", which the
// popup shows the same way.
//
// The device limit is not a failure of the proxy either (owner approval
// 2026-12-21). A hosted proxy counts toward the network's concurrent client
// limit (pro.yml concurrent_clients, 2 on the free plan) when it goes active,
// so with the network's other devices connected the platform refuses it, and
// the proxy holds off reconnecting for 15 to 20 minutes. Its checks then fail
// like an outage's. When a run would report the proxy unanswered or
// unreachable, it asks the server's proxies list whether the limit holds the
// install's proxy off (bridge/api.ts proxyClientLimit), and reports
// "client_limit" in its place, with what the popup offers: Get Pro when UR Pro
// lifts the limit, else to free a slot. The proxy stays set, as for any
// failure; the checks go on, and the first that passes ends it. A list that
// does not come back keeps a client_limit report that holds. A device freed
// meanwhile lets the proxy back in once its hold ends, which the extension
// cannot shorten: until then the checks report the wait for a provider.
//
// Neither is a proxy the server refuses because hosted proxies are part of Pro
// (utils/hosted-proxies.ts). No provider ends that wait, so a failed run asks
// the server's proxies list, with the balance, and when the list says so the
// outcome is "pro_required", before any other. The run records nothing and
// leaves the proxy as it is, as every run does: the background takes it off and
// tells the user (background/index.ts, bridge/background.ts
// endRefusedProxy). A list that does not come back, or says nothing of it,
// changes nothing.
//
// A connect or a disconnect starts the health state afresh (clearProxyHealth).
// A run that began before it describes a proxy that is no longer there, so it
// records nothing ("idle").
//
// The failure count lives in storage because the service worker can stop
// between two runs. So do the episode and what a run last told the popup
// (utils/proxy-health-report.ts), for a popup that opens after it.
import { proxyManager } from "./proxy-manager";
import { getMessage } from "./i18n";
import { parseJwtClaims } from "./jwt-claims";
import { notificationsGranted } from "./alerts-permission";
import {
	isOutOfData,
	clearOutOfDataBadge,
	clearOutOfDataNotification,
	postOutOfDataNotification,
	showOutOfDataBadge,
	type BalanceReading,
} from "./out-of-balance";
import {
	STORAGE_KEY_CLIENT_LIMIT,
	STORAGE_KEY_OUT_OF_BALANCE,
	STORAGE_KEY_OUT_OF_BALANCE_ENDED_AT,
	STORAGE_KEY_PROXY_CONNECT_CHECK,
	STORAGE_KEY_PROXY_HEALTH_REPORT,
	outOfBalanceEndedAt,
	outOfBalanceEpisode,
	parseClientLimitPrompt,
	proxyHealthReport,
	type ClientLimitPrompt,
	type OutOfBalanceEpisode,
	type OutOfBalancePlan,
	type ProxyHealthReport,
} from "./proxy-health-report";
import { insufficientBalanceNoticeAlerts } from "@urnetwork/sdk/client";
import { networkProxyList, proxyClientLimit, subscriptionBalance, type NetworkProxies } from "../bridge/api";
import { isProRequired, noteHostedProxies } from "./hosted-proxies";
import type { FirefoxGlobal } from "../types/firefox-webext";

export type ProxyHealthSettings = {
	// fetched through the proxy, so it must not be on the bypass list
	probeUrl: string;
	// ms before a probe counts as failed
	probeTimeoutMs: number;
	// failed runs in a row before the checks report the proxy unreachable (the
	// popup's wait for a provider) and mark its client failed; non-positive
	// never does. The proxy stays set either way.
	failuresBeforeUnreachable: number;
	// ms that must pass after a counted failure before another failure counts,
	// and before a proxy error starts a check. Under the one-minute schedule,
	// so a late alarm still counts.
	failureSpacingMs: number;
	// ms after a counted failure within which the next one is in a row with it;
	// later, the checks stood still meanwhile (the computer slept, the browser
	// was closed) and the run starts over. Over two checks of the one-minute
	// schedule, so a late alarm does not break a run. Non-positive never starts
	// it over.
	failureRunMs: number;
	// ms the first check after a connect probes for before it gives up, which
	// is how long the popup shows Connecting at most; each probe is cut to the
	// time left. Non-positive: no check, Connected once the proxy is set.
	connectCheckTimeoutMs: number;
	// ms between that check's failed probe and its next one
	connectCheckRetryMs: number;
};

export function defaultProxyHealthSettings(): ProxyHealthSettings {
	return {
		probeUrl: "https://api-v4.bringyour.com/my-ip-info",
		probeTimeoutMs: 8_000,
		// three failures of the one-minute schedule: a proxy host restart or a
		// brief network loss recovers inside it
		failuresBeforeUnreachable: 3,
		failureSpacingMs: 45_000,
		failureRunMs: 180_000,
		// a new client usually answers within seconds; this leaves room for two
		// whole probes and a few quick ones, and keeps a proxy that never
		// answers from holding the popup at Connecting for long
		connectCheckTimeoutMs: 20_000,
		connectCheckRetryMs: 2_000,
	};
}

export const STORAGE_KEY_PROXY_HEALTH_FAILURES = "proxy_health_failures";
// when the last counted failure was, ms
export const STORAGE_KEY_PROXY_HEALTH_FAILED_AT = "proxy_health_failed_at";
// An older version's record of when it took the proxy off for a failing
// health check (before 2026-12-16). Nothing writes it now; a connect or a
// disconnect removes it.
const STORAGE_KEY_PROXY_FALLBACK_AT = "proxy_fallback_at";
// the install's client (bridge/background.ts) that the checks last found
// unreachable (the proxy stays set). A connect asks the server whether it
// still has that client before it applies it again. A disconnect keeps it.
export const STORAGE_KEY_PROXY_FAILED_CLIENT_ID = "proxy_failed_client_id";
// the install's applied client (bridge/background.ts STORAGE_KEY_CLIENT_ID)
const STORAGE_KEY_CLIENT_ID = "proxy_client_id";

// What a run found: no proxy of ours to check (or a connect or disconnect
// since the run began), a healthy proxy, a failure that has not reached the
// threshold, a failing proxy at or past the threshold ("unreachable"), or an
// account with no data left. The proxy stays set in every one of them.
// "unanswered": the first check after a connect found no answer in time, a
// failure below the threshold. The popup shows "unanswered" and
// "unreachable" as waiting for a provider. "skipped": a proxy error right
// after a counted failure, which starts no check, or a connect check turned
// off (connectCheckTimeoutMs). "client_limit": a run that would report
// "unanswered" or "unreachable" found the network's device limit holding the
// proxy off. "pro_required": the server refuses the network a hosted proxy
// without Pro; the caller takes the proxy off. An older version also had
// "fell_back", the proxy taken off with the kill switch off.
export type ProxyHealthOutcome =
	| "idle"
	| "healthy"
	| "failing"
	| "unanswered"
	| "unreachable"
	| "out_of_balance"
	| "client_limit"
	| "pro_required"
	| "skipped";

// what asked for a check: the one-minute schedule, or a proxy error the
// browser reported (and the popup's request for one)
export type ProxyHealthTrigger = "scheduled" | "proxy_error";

function isFirefox(): boolean {
	return Boolean((globalThis as FirefoxGlobal).browser?.proxy?.onRequest);
}

// moves with every connect and disconnect (clearProxyHealth); a run compares
// it with the value it began with before it records anything
let healthGeneration = 0;

// whether no connect or disconnect came since the call
function currentGeneration(): () => boolean {
	const generation = healthGeneration;
	return () => generation === healthGeneration;
}

type Failures = { count: number; at: number | null };

// Whether `at` is right after a counted failure, which the failure then counts
// with. A failure ahead of `at` is a clock that was set back: not right after.
function rightAfterFailure(failures: Failures, at: number, settings: ProxyHealthSettings): boolean {
	if (failures.at === null) return false;
	const since = at - failures.at;
	return 0 <= since && since < settings.failureSpacingMs;
}

// The failures in a row that a failure at `at` adds to: none once the checks
// stood still since the last one. A clock that was set back says nothing about
// that, and keeps them.
function failuresInARow(failures: Failures, at: number, settings: ProxyHealthSettings): number {
	if (failures.at === null || settings.failureRunMs <= 0) return failures.count;
	return settings.failureRunMs < at - failures.at ? 0 : failures.count;
}

async function loadFailures(): Promise<Failures> {
	const result = await chrome.storage.local.get([
		STORAGE_KEY_PROXY_HEALTH_FAILURES,
		STORAGE_KEY_PROXY_HEALTH_FAILED_AT,
	]);
	const count = result[STORAGE_KEY_PROXY_HEALTH_FAILURES];
	const at = result[STORAGE_KEY_PROXY_HEALTH_FAILED_AT];
	return {
		count: typeof count === "number" && 0 < count ? count : 0,
		at: typeof at === "number" ? at : null,
	};
}

/**
 * Starts the failure count afresh and ends an out-of-balance episode, the
 * report a popup would open to, and a run in progress's right to record (a
 * connect or disconnect).
 */
export async function clearProxyHealth(now: number = Date.now()): Promise<void> {
	healthGeneration++;
	const episode = await outOfBalanceEpisode();
	await chrome.storage.local.remove([
		STORAGE_KEY_PROXY_HEALTH_FAILURES,
		STORAGE_KEY_PROXY_HEALTH_FAILED_AT,
		STORAGE_KEY_PROXY_FALLBACK_AT,
		STORAGE_KEY_PROXY_HEALTH_REPORT,
		STORAGE_KEY_CLIENT_LIMIT,
		STORAGE_KEY_OUT_OF_BALANCE,
		STORAGE_KEY_PROXY_CONNECT_CHECK,
	]);
	if (episode) {
		await chrome.storage.local.set({ [STORAGE_KEY_OUT_OF_BALANCE_ENDED_AT]: now });
		await clearOutOfDataNotification();
		await clearOutOfDataBadge();
	}
}

/** The client the checks last gave up on, if any. */
export async function failedClientId(): Promise<string | null> {
	const result = await chrome.storage.local.get(STORAGE_KEY_PROXY_FAILED_CLIENT_ID);
	const value = result[STORAGE_KEY_PROXY_FAILED_CLIENT_ID];
	return typeof value === "string" && value !== "" ? value : null;
}

/** Puts the client in question: the next connect asks whether the server still has it. */
export async function questionClient(clientId: string): Promise<void> {
	await chrome.storage.local.set({ [STORAGE_KEY_PROXY_FAILED_CLIENT_ID]: clientId });
}

/** Forgets the failed client: it was replaced, removed, or the server still has it. */
export async function clearFailedClient(): Promise<void> {
	await chrome.storage.local.remove(STORAGE_KEY_PROXY_FAILED_CLIENT_ID);
}

// Writes down the applied client as the one the checks gave up on. The server
// may have removed it (ur.io's Proxies page, a trim, the idle reap), and then
// every connect that applied it again went through a proxy that refuses it.
async function markClientFailed(): Promise<void> {
	const result = await chrome.storage.local.get(STORAGE_KEY_CLIENT_ID);
	const clientId = result[STORAGE_KEY_CLIENT_ID];
	if (typeof clientId === "string" && clientId !== "") {
		await questionClient(clientId);
	}
}

async function probe(settings: ProxyHealthSettings, timeoutMs: number = settings.probeTimeoutMs): Promise<boolean> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(settings.probeUrl, { signal: controller.signal });
		return res.ok;
	} catch {
		return false;
	} finally {
		clearTimeout(timeoutId);
	}
}

// tells an open popup (utils/connection-manager.ts); nothing listens otherwise.
// `plan` goes with out_of_balance, `prompt` with client_limit.
function tellPopup(outcome: ProxyHealthOutcome, plan?: OutOfBalancePlan, prompt?: ClientLimitPrompt): void {
	const message: Record<string, unknown> = { type: "PROXY_HEALTH", outcome };
	if (plan) message.plan = plan;
	if (prompt) message.prompt = prompt;
	chrome.runtime.sendMessage(message).catch(() => {});
}

// keeps a failure report for a popup that opens later, then tells an open one
async function reportFailure(report: Extract<ProxyHealthReport, "unanswered" | "unreachable">): Promise<void> {
	await chrome.storage.local.set({ [STORAGE_KEY_PROXY_HEALTH_REPORT]: report });
	await chrome.storage.local.remove(STORAGE_KEY_CLIENT_LIMIT);
	tellPopup(report);
}

// The server's proxies list, and what it says about hosted proxies being part of
// Pro, which is kept (utils/hosted-proxies.ts). null: the list did not come
// back (no jwt, or the api did not answer).
type ProxiesReading = { list: NetworkProxies; proRequired: boolean };
async function readProxies(): Promise<ProxiesReading | null> {
	try {
		const { by_jwt: jwt } = await chrome.storage.local.get("by_jwt");
		if (typeof jwt !== "string" || jwt === "") return null;
		const list = await networkProxyList(jwt);
		if (!list) return null;
		return { list, proRequired: isProRequired(await noteHostedProxies(jwt, list)) };
	} catch {
		return null;
	}
}

// What the device limit offers for the install's proxy, read from the server's
// proxies list: a prompt while the limit holds the proxy off, "none" when it
// does not, null when the list did not come back (no jwt, no client, or the
// api did not answer). `proxies` is the list when the run read it.
async function readClientLimit(proxies: ProxiesReading | null): Promise<ClientLimitPrompt | "none" | null> {
	const result = await chrome.storage.local.get(["by_jwt", STORAGE_KEY_CLIENT_ID]);
	const jwt = result["by_jwt"];
	const clientId = result[STORAGE_KEY_CLIENT_ID];
	if (typeof jwt !== "string" || jwt === "" || typeof clientId !== "string" || clientId === "") return null;
	try {
		return await (proxies ? proxyClientLimit(jwt, clientId, proxies.list) : proxyClientLimit(jwt, clientId));
	} catch {
		return null;
	}
}

// Reports a proxy that does not answer: the device limit when the server says
// the limit holds the install's proxy off, else `report`, the wait for a
// provider. A list that does not come back keeps a client_limit report that
// holds, with its prompt, as an unread balance keeps an episode. `current` is
// false once a connect or disconnect came since the run began; nothing is
// recorded then ("idle").
async function reportNoAnswer(
	report: Extract<ProxyHealthReport, "unanswered" | "unreachable">,
	current: () => boolean,
	proxies: ProxiesReading | null,
): Promise<ProxyHealthOutcome> {
	const reading = await readClientLimit(proxies);
	if (!current()) {
		return "idle";
	}
	let prompt: ClientLimitPrompt | null = reading === "none" ? null : reading;
	if (reading === null && (await proxyHealthReport()) === "client_limit") {
		const kept = await chrome.storage.local.get(STORAGE_KEY_CLIENT_LIMIT);
		prompt = parseClientLimitPrompt(kept[STORAGE_KEY_CLIENT_LIMIT]) ?? "remove_client";
	}
	if (!prompt) {
		await reportFailure(report);
		return report;
	}
	await chrome.storage.local.set({
		[STORAGE_KEY_PROXY_HEALTH_REPORT]: "client_limit",
		[STORAGE_KEY_CLIENT_LIMIT]: prompt,
	});
	tellPopup("client_limit", undefined, prompt);
	return "client_limit";
}

/**
 * Reports the proxy unreachable without a check: the bridge knows the client
 * the browser points at is gone (a replacement failed after the install gave
 * it back, bridge/background.ts leaveGivenBackProxy). The proxy stays set, and
 * the popup shows the wait for a provider until a check passes, a connect or a
 * disconnect.
 */
export async function reportProxyUnreachable(): Promise<void> {
	await reportFailure("unreachable");
}

// The account's balance as out of data or not, or null when it did not come
// back: no jwt, or the api did not answer.
async function readBalance(): Promise<{ outOfData: boolean; plan: OutOfBalancePlan } | null> {
	const { by_jwt: jwt } = await chrome.storage.local.get("by_jwt");
	if (typeof jwt !== "string" || jwt === "") return null;
	let reading: BalanceReading | null;
	try {
		reading = await subscriptionBalance(jwt);
	} catch {
		reading = null;
	}
	if (!reading) return null;
	// ur.io's Pro (AuthContext isPro) also takes the jwt's own claim
	const pro = reading.pro || parseJwtClaims(jwt)?.pro === true;
	return { outOfData: isOutOfData(reading), plan: pro ? "pro" : "free" };
}

// Starts or carries on an out-of-balance episode: no failure counted, the
// proxy stays set and holds the traffic as at any failure, the popup is told,
// the toolbar badge shows it, and the one notification is posted once the
// browser allows it.
// An episode that starts soon after the last one ended is quiet (the sdk's
// quiet time): it counts as notified, so it posts no new notification.
async function holdOutOfBalance(
	plan: OutOfBalancePlan,
	episode: OutOfBalanceEpisode | null,
	now: number,
): Promise<ProxyHealthOutcome> {
	const quiet = !episode && !insufficientBalanceNoticeAlerts(await outOfBalanceEndedAt(), now);
	const next: OutOfBalanceEpisode = {
		plan,
		since: episode?.since ?? now,
		notified: episode?.notified ?? quiet,
	};
	// every run, so a browser restart that dropped the badge gets it back
	await showOutOfDataBadge();
	if (!next.notified) {
		next.notified = await postOutOfDataNotification(getMessage, plan === "pro", now);
	} else if (!(await notificationsGranted())) {
		// the user took the permission back: once they turn alerts on again,
		// the episode's notification is posted anew
		next.notified = false;
	}
	await chrome.storage.local.remove(STORAGE_KEY_CLIENT_LIMIT);
	await chrome.storage.local.set({
		[STORAGE_KEY_OUT_OF_BALANCE]: next,
		[STORAGE_KEY_PROXY_HEALTH_REPORT]: "out_of_balance",
		// the next failure counts afresh once data is back
		[STORAGE_KEY_PROXY_HEALTH_FAILURES]: 0,
		[STORAGE_KEY_PROXY_HEALTH_FAILED_AT]: now,
	});
	tellPopup("out_of_balance", plan);
	return "out_of_balance";
}

// the balance has data again, or a check passed: the episode is over
async function endOutOfBalance(now: number): Promise<void> {
	await chrome.storage.local.remove([STORAGE_KEY_OUT_OF_BALANCE, STORAGE_KEY_PROXY_HEALTH_REPORT]);
	await chrome.storage.local.set({ [STORAGE_KEY_OUT_OF_BALANCE_ENDED_AT]: now });
	await clearOutOfDataNotification();
	await clearOutOfDataBadge();
}

/**
 * One run of the check. It never changes the proxy: a failing proxy stays set,
 * so the session the pages see does not change either.
 */
export async function performHealthCheck(
	settings: ProxyHealthSettings = defaultProxyHealthSettings(),
	now: () => number = Date.now,
): Promise<ProxyHealthOutcome> {
	const current = currentGeneration();
	// Firefox: connected, but the listener does not answer with the proxy (the
	// saved connection was not restored, or the listener went): restore it and
	// leave the check to the next run, which sees fresh state
	if (isFirefox() && !proxyManager.isListenerActive()) {
		const stored = await chrome.storage.local.get("proxy_enabled");
		if (stored["proxy_enabled"]) {
			await proxyManager.restoreState();
			return "idle";
		}
	}

	// another extension's proxy, or none, is not this extension's to check
	const state = await proxyManager.getActualProxyState();
	if (!state.enabled || state.mode !== "fixed") {
		return "idle";
	}

	const failuresBefore = await loadFailures();
	const episode = await outOfBalanceEpisode();
	if (await probe(settings)) {
		if (episode) {
			await endOutOfBalance(now());
		}
		if (0 < failuresBefore.count || failuresBefore.at !== null || episode) {
			// a report is only ever kept after failures, so this ends it too
			await chrome.storage.local.remove([
				STORAGE_KEY_PROXY_HEALTH_FAILURES,
				STORAGE_KEY_PROXY_HEALTH_FAILED_AT,
				STORAGE_KEY_PROXY_HEALTH_REPORT,
				STORAGE_KEY_CLIENT_LIMIT,
			]);
			tellPopup("healthy");
		}
		return "healthy";
	}

	return failedRun(failuresBefore, episode, now(), settings, current, await readAccount());
}

// What a failed run asks the server, together: the account's balance, and the
// network's proxies list. Each null when it did not come back.
type AccountReading = {
	balance: { outOfData: boolean; plan: OutOfBalancePlan } | null;
	proxies: ProxiesReading | null;
};
async function readAccount(): Promise<AccountReading> {
	const [balance, proxies] = await Promise.all([readBalance(), readProxies()]);
	return { balance, proxies };
}

// What a run whose probe failed comes to: "pro_required" when the server
// refuses the network a hosted proxy, an out-of-balance episode, a failure
// counted, or, at the threshold, the report that the proxy is unreachable, or
// the device limit that holds it off (reportNoAnswer).
// None of them takes the proxy off. `current` is false once a connect or
// disconnect came since the run began; the run then records nothing ("idle"),
// since it describes a proxy that is gone, and a failure it counted would
// report the new one unreachable early.
async function failedRun(
	failuresBefore: Failures,
	episode: OutOfBalanceEpisode | null,
	at: number,
	settings: ProxyHealthSettings,
	current: () => boolean,
	{ balance, proxies }: AccountReading,
): Promise<ProxyHealthOutcome> {
	if (!current()) {
		return "idle";
	}
	// the server refuses the proxy: no provider, and no data, brings it back
	if (proxies?.proRequired) {
		return "pro_required";
	}
	// out of data: the proxy is fine, the account is not
	if (balance?.outOfData) {
		return holdOutOfBalance(balance.plan, episode, at);
	}
	if (episode) {
		if (!balance) {
			// the balance did not come back: still out of data, as far as is known
			return holdOutOfBalance(episode.plan, episode, at);
		}
		// data is back, and the proxy still does not answer: a failure like any,
		// and the popup leaves the alert for the state such a failure shows
		await endOutOfBalance(at);
		tellPopup("failing");
	}

	if (rightAfterFailure(failuresBefore, at, settings)) {
		// counted already: a burst counts once
		return "failing";
	}
	const failures = failuresInARow(failuresBefore, at, settings) + 1;
	await chrome.storage.local.set({
		[STORAGE_KEY_PROXY_HEALTH_FAILURES]: failures,
		[STORAGE_KEY_PROXY_HEALTH_FAILED_AT]: at,
	});
	if (settings.failuresBeforeUnreachable <= 0 || failures < settings.failuresBeforeUnreachable) {
		return "failing";
	}

	// The proxy stays set: a connected browser waits for a provider and never
	// goes direct on its own (owner rule 2026-12-16). Until then, a kill switch that was off took the proxy off
	// here. The client is marked failed for the next connect, and the popup is
	// told the browser is waiting, or held at the device limit.
	await markClientFailed();
	if (!current()) {
		return "idle";
	}
	return reportNoAnswer("unreachable", current, proxies);
}

// the check in progress, which a request while it runs shares
let running: Promise<ProxyHealthOutcome> | null = null;
// the check after a connect while it runs (checkAfterConnect), which a popup
// that opens during it waits for (connectCheckOutcome)
let connectCheck: Promise<ProxyHealthOutcome> | null = null;

/**
 * The first check after a connect (background/index.ts POPUP_CONNECT): the
 * popup shows Connecting until it ends. It probes until a probe passes
 * ("healthy"), waiting connectCheckRetryMs after each one that fails, for at
 * most connectCheckTimeoutMs. When no probe passed in that time, it is a
 * failed run like any (failedRun): out of data starts an out-of-balance
 * episode; otherwise one failure counts, and the proxy stays set with the
 * report "unanswered" (below failuresBeforeUnreachable; at it, "unreachable"),
 * or "client_limit" when the device limit holds the proxy off, which the next
 * passing check ends. "pro_required": the server refuses the network a hosted
 * proxy. "idle": the proxy is not this
 * extension's, or a connect or disconnect came since.
 *
 * It is the one check at a time: it waits for a check already in progress,
 * and requestHealthCheck shares it while it runs.
 */
export function checkAfterConnect(
	settings: ProxyHealthSettings = defaultProxyHealthSettings(),
	now: () => number = Date.now,
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<ProxyHealthOutcome> {
	const current = currentGeneration();
	const before = running;
	const run = (async (): Promise<ProxyHealthOutcome> => {
		if (settings.connectCheckTimeoutMs <= 0) {
			return "skipped";
		}
		if (before) {
			await before.catch(() => "idle");
		}
		if (!current()) {
			return "idle";
		}
		await chrome.storage.local.set({ [STORAGE_KEY_PROXY_CONNECT_CHECK]: true });
		try {
			const deadline = now() + settings.connectCheckTimeoutMs;
			for (;;) {
				const state = await proxyManager.getActualProxyState();
				if (!current() || !state.enabled || state.mode !== "fixed") {
					return "idle";
				}
				if (await probe(settings, Math.min(settings.probeTimeoutMs, deadline - now()))) {
					return "healthy";
				}
				// no time left for a probe after the wait
				if (deadline - now() <= settings.connectCheckRetryMs) {
					break;
				}
				await sleep(settings.connectCheckRetryMs);
			}
			if (!current()) {
				return "idle";
			}
			const account = await readAccount();
			const outcome = await failedRun(
				await loadFailures(),
				await outOfBalanceEpisode(),
				now(),
				settings,
				current,
				account,
			);
			if (outcome !== "failing") {
				return outcome;
			}
			if (!current()) {
				return "idle";
			}
			return reportNoAnswer("unanswered", current, account.proxies);
		} finally {
			// a connect or disconnect since removed it, and may have set its own
			if (current()) {
				await chrome.storage.local.remove(STORAGE_KEY_PROXY_CONNECT_CHECK);
			}
		}
	})();
	running = run;
	connectCheck = run;
	const done = () => {
		if (running === run) running = null;
		if (connectCheck === run) connectCheck = null;
	};
	run.then(done, done);
	return run;
}

/**
 * The outcome of the check after a connect that runs now, once it ends, for a
 * popup that opened during it; null at once when none runs (a background that
 * stopped mid-check runs none).
 */
export function connectCheckOutcome(): Promise<ProxyHealthOutcome | null> {
	return connectCheck ?? Promise.resolve(null);
}

/**
 * Asks for a check: the one in progress if there is one, else a new one. A
 * proxy error within failureSpacingMs of a counted failure starts none
 * ("skipped"): it cannot count, and its own probe would fail through the same
 * proxy and report another error.
 */
export function requestHealthCheck(
	trigger: ProxyHealthTrigger,
	settings: ProxyHealthSettings = defaultProxyHealthSettings(),
	now: () => number = Date.now,
): Promise<ProxyHealthOutcome> {
	if (running) return running;
	const run = (async (): Promise<ProxyHealthOutcome> => {
		if (trigger === "proxy_error") {
			if (rightAfterFailure(await loadFailures(), now(), settings)) return "skipped";
		}
		return performHealthCheck(settings, now);
	})();
	running = run;
	const done = () => {
		if (running === run) running = null;
	};
	run.then(done, done);
	return run;
}
