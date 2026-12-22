// What the background's health check (utils/proxy-health.ts) last told the
// popup about the install's proxy, kept for as long as it holds so that a
// popup opened later shows what a popup open all along was told
// (utils/connection-manager.ts reattach):
// - unanswered: the first check after a connect found no answer in time; the
//   proxy stays set and the checks go on (checkAfterConnect);
// - unreachable: the proxy failed its checks failuresBeforeUnreachable times in
//   a row; it stays set and the checks go on;
// - out_of_balance: a check failed because the account has no data left, and
//   the proxy stays set (an out-of-balance episode, kept with its plan under
//   STORAGE_KEY_OUT_OF_BALANCE);
// - client_limit: the proxy does not answer because the network's connected
//   devices fill its plan's concurrent limit, and the platform refuses the
//   proxy's connection (the server's proxies list says so, bridge/api.ts
//   proxyClientLimit); kept with what the popup offers under
//   STORAGE_KEY_CLIENT_LIMIT. In place of unanswered or unreachable (owner
//   approval 2026-12-21: before, a free user at the device limit saw the wait
//   for a provider).
// The proxy stays set in all four: the browser's
// traffic waits at it (owner rule 2026-12-16). The popup shows the first two
// as waiting for a provider, and client_limit as the device limit. A passing check, a connect and a disconnect end
// the report. An older version also kept "fell_back" (the proxy taken off with
// the kill switch off), which reads as no report: the proxy is off, and the
// popup shows Disconnected. Its own module so the popup reads it without
// loading the health check.
export type ProxyHealthReport = "unanswered" | "unreachable" | "out_of_balance" | "client_limit";

// What the device-limit notice offers, as the apps' client limit prompt does
// (sdk client_limit_status.go): upgrade, UR Pro lifts the limit (a free
// network); remove_client, no upgrade does, so a slot has to be freed
export type ClientLimitPrompt = "upgrade" | "remove_client";

// free: the free plan, which the next free grant (00:00 UTC), an upgrade or a
// data pack ends; pro: a Pro account at its plan's data, which is never
// offered an upgrade (the apps' "Data limit reached")
export type OutOfBalancePlan = "free" | "pro";

export type OutOfBalanceEpisode = {
	plan: OutOfBalancePlan;
	// when the episode started, ms
	since: number;
	// whether its one browser notification was posted
	notified: boolean;
};

export const STORAGE_KEY_PROXY_HEALTH_REPORT = "proxy_health_report";
export const STORAGE_KEY_OUT_OF_BALANCE = "proxy_out_of_balance";
// the prompt of a client_limit report (ClientLimitPrompt)
export const STORAGE_KEY_CLIENT_LIMIT = "proxy_client_limit";
// when the last out-of-balance episode ended and its badge and notification
// went away, ms: the next one is quiet if it comes back soon after
// (utils/proxy-health.ts holdOutOfBalance)
export const STORAGE_KEY_OUT_OF_BALANCE_ENDED_AT = "proxy_out_of_balance_ended_at";
// set while the first check after a connect runs (utils/proxy-health.ts
// checkAfterConnect), so that a popup opened during it shows Connecting and
// asks the background for its outcome. Kept after a background that stopped
// mid-check, whose answer then comes at once; a connect or disconnect ends it.
export const STORAGE_KEY_PROXY_CONNECT_CHECK = "proxy_connect_check";

/** The report that holds, if any. */
export async function proxyHealthReport(): Promise<ProxyHealthReport | null> {
	const result = await chrome.storage.local.get(STORAGE_KEY_PROXY_HEALTH_REPORT);
	return parseReport(result[STORAGE_KEY_PROXY_HEALTH_REPORT]);
}

export function parseReport(value: unknown): ProxyHealthReport | null {
	return value === "unanswered" || value === "unreachable" || value === "out_of_balance" || value === "client_limit"
		? value
		: null;
}

export function parseClientLimitPrompt(value: unknown): ClientLimitPrompt | null {
	return value === "upgrade" || value === "remove_client" ? value : null;
}

/** Whether the first check after a connect may be running. */
export async function connectCheckPending(): Promise<boolean> {
	const result = await chrome.storage.local.get(STORAGE_KEY_PROXY_CONNECT_CHECK);
	return result[STORAGE_KEY_PROXY_CONNECT_CHECK] === true;
}

export function parsePlan(value: unknown): OutOfBalancePlan | null {
	return value === "free" || value === "pro" ? value : null;
}

/** The out-of-balance episode in progress, if any. */
export async function outOfBalanceEpisode(): Promise<OutOfBalanceEpisode | null> {
	const result = await chrome.storage.local.get(STORAGE_KEY_OUT_OF_BALANCE);
	const value = result[STORAGE_KEY_OUT_OF_BALANCE] as Partial<OutOfBalanceEpisode> | undefined;
	const plan = parsePlan(value?.plan);
	if (!value || !plan) return null;
	return {
		plan,
		since: typeof value.since === "number" ? value.since : 0,
		notified: value.notified === true,
	};
}

/** When the last out-of-balance episode ended, ms, or null if none did. */
export async function outOfBalanceEndedAt(): Promise<number | null> {
	const result = await chrome.storage.local.get(STORAGE_KEY_OUT_OF_BALANCE_ENDED_AT);
	const value = result[STORAGE_KEY_OUT_OF_BALANCE_ENDED_AT];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The report that holds, with the plan of an out-of-balance one and the
 * prompt of a client_limit one. A prompt that cannot be read offers no
 * upgrade, as the apps do for a hold they cannot tell the plan of.
 */
export async function proxyHealthReportWithPlan(): Promise<{
	report: ProxyHealthReport;
	plan: OutOfBalancePlan | null;
	prompt?: ClientLimitPrompt;
} | null> {
	const report = await proxyHealthReport();
	if (!report) return null;
	if (report === "client_limit") {
		const result = await chrome.storage.local.get(STORAGE_KEY_CLIENT_LIMIT);
		return { report, plan: null, prompt: parseClientLimitPrompt(result[STORAGE_KEY_CLIENT_LIMIT]) ?? "remove_client" };
	}
	if (report !== "out_of_balance") return { report, plan: null };
	return { report, plan: (await outOfBalanceEpisode())?.plan ?? "free" };
}
