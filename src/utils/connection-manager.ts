// The popup's view of the connection. The background owns the connection
// (bridge/background.ts): the install's one hosted proxy client, applied to the
// browser as its one proxy, and the health check that keeps watching it while
// the popup is closed (utils/proxy-health.ts). Connect, disconnect and logout
// are requests to the background (background/index.ts POPUP_*); this object
// shows their outcome, and what the health check reports: what it last
// reported when the popup opens (utils/proxy-health-report.ts), and each
// report while the popup is open. It provisions nothing itself, so a closed
// popup leaves no client behind, and nothing in it reconnects.
//
// The popup opens loading, showing no state until the background answers
// (reattach): never Disconnected or Connect over a proxy that may be set.
//
// A connect shows Connecting until the first health check after it ends
// (extension#27): a proxy that is set may not carry traffic yet. The
// background answers the connect once that check passed (Connected), or found
// no answer in time (waiting for a provider), or found the account out of
// data. A popup that opens while the check runs shows Connecting, and waits
// for the same end (POPUP_CONNECT_CHECK).
//
// While connected, the browser's traffic is held at the proxy
// (connect/CODESTYLE.md, "Connected apps hold traffic until a provider is
// available", owner 2026-12-16): a proxy that does not answer is never
// taken off, and the popup shows that the browser waits for a provider. Only
// the user's Disconnect takes the proxy off.
//
// One proxy the extension does take off: the server refuses it because hosted
// proxies are part of Pro (utils/hosted-proxies.ts). The popup is then
// disconnected, with no error, and its Pro screen says the rest
// (popup/components/HostedProxiesNotice.tsx), from what is kept in storage.
//
// Not safe for concurrent use: the popup drives one instance at a time.
import { getMessage } from "./i18n";
import { SIGN_IN_REQUIRED } from "./own-sign-in";
import {
	connectCheckPending,
	proxyHealthReportWithPlan,
	parseClientLimitPrompt,
	parsePlan,
	type ClientLimitPrompt,
	type OutOfBalancePlan,
	type ProxyHealthReport,
} from "./proxy-health-report";
import {
	isControlRefusal,
	refusalOfCode,
	type ProxyControl,
	type ProxyControlRefusal,
	type ProxyView,
} from "./proxy-control";
import { HOSTED_PROXIES_REFUSAL, PROXY_RESUMED_MESSAGE } from "./hosted-proxies";
import type { ConnectLocation } from "./sdk-types";

// - loading: the popup opened and the background has not said yet;
// - connecting: a connect is in progress, until the first health check after
//   it ends;
// - waiting: the proxy is set and does not answer, so the browser's traffic
//   waits at it until it answers or the user disconnects: the first check after the connect found no answer in time, or the
//   checks found the proxy unreachable, and the checks go on. The popup says
//   it is waiting for a provider. Until 2026-12-16 this was "degraded", and a
//   kill switch that was off took the proxy off after three failed checks
//   instead;
// - out_of_balance: the proxy is set and the account has no data left, so the
//   browser is offline until data is available or a disconnect
//   (utils/out-of-balance.ts);
// - client_limit: the proxy is set and does not answer because the network's
//   connected devices fill its plan's limit, so the platform refuses the
//   proxy and the browser is offline until a slot frees, an upgrade, or a
//   disconnect. The popup says the device limit is reached (owner approval
//   2026-12-21; until then it said it was waiting for a provider);
// - blocked: another extension holds the browser's proxy setting with
//   priority, or policy fixes it, so the extension cannot connect.
export type ConnectionStatus =
	| "loading"
	| "idle"
	| "connecting"
	| "connected"
	| "waiting"
	| "out_of_balance"
	| "client_limit"
	| "blocked"
	| "error";

// The out-of-data alert. held: the proxy is set and holds the browser's
// traffic; false once the user disconnected from it, which keeps the alert, so
// that ur.io's Get Pro and Buy data, which cannot load through the held proxy,
// are there to open.
export type OutOfBalanceAlert = { plan: OutOfBalancePlan; held: boolean };

// The device-limit notice: what it offers (utils/proxy-health-report.ts
// ClientLimitPrompt), Get Pro or a freed slot. held: the proxy is set and holds
// the browser's traffic; false once the user disconnected from it, which keeps
// the notice, as the out-of-data alert is kept, so that ur.io's Get Pro, which
// cannot load through the held proxy, is there to open.
export type ClientLimitAlert = { prompt: ClientLimitPrompt; held: boolean };

// Who keeps the proxy setting from this extension, and whether the extension
// still means to be connected (its value waits under the other one's, and a
// Disconnect ends it).
export type BlockedProxy = { control: ProxyControlRefusal; intent: boolean };

export interface ConnectionManagerCallbacks {
	onStatusChange: (status: ConnectionStatus) => void;
	onProxyChange: (config: null) => void;
	// why a connect failed (the server's reason, or the popup's own message);
	// null when there is nothing to say. A failure with the proxy still set
	// (connected, waiting or out of balance) is a location change that did not
	// happen.
	onError: (message: string | null) => void;
	// whether the failure onError says is that the connect needs a new sign-in
	onSignInRequired?: (required: boolean) => void;
	onOutOfBalance?: (alert: OutOfBalanceAlert | null) => void;
	onClientLimit?: (alert: ClientLimitAlert | null) => void;
	onBlocked?: (blocked: BlockedProxy | null) => void;
}

// what a connect came to: connected; failed with the install's previous proxy
// still set (kept); failed with none; refused because the extension cannot
// set the proxy (blocked), or because hosted proxies are part of Pro
// (pro_required); or not run (another request was in progress)
export type ConnectResult = "connected" | "kept" | "failed" | "blocked" | "pro_required" | "skipped";

// Sends one message to the background and resolves its answer.
export type BackgroundSendFn = (message: Record<string, unknown>) => Promise<unknown>;

// health: how the first check after a connect ended (utils/proxy-health.ts
// ProxyHealthOutcome), null when none ran; an older background leaves it out
type BackgroundAnswer =
	| { success?: boolean; error?: string; code?: string; view?: Partial<ProxyView>; health?: unknown }
	| undefined;

// the proxy set by a connect that answered without a view
const OWN_VIEW: ProxyView = { enabled: true, control: "ours", intent: true };

// the proxy as the background reported it, or null when it could not say
function parseView(value: unknown): ProxyView | null {
	if (!value || typeof value !== "object") return null;
	const view = value as Partial<ProxyView>;
	const controls: ProxyControl[] = ["ours", "available", "other_extension", "policy"];
	return {
		enabled: view.enabled === true,
		control: controls.includes(view.control as ProxyControl) ? (view.control as ProxyControl) : "available",
		intent: view.intent === true,
	};
}

type HeldReport = { report: ProxyHealthReport; plan: OutOfBalancePlan | null; prompt?: ClientLimitPrompt } | null;

// the background's own connect failures (bridge/background.ts), whose English
// is not the server's: the popup says them in its own words
const OWN_FAILURE_CODES = ["incomplete_config", "not_setup"];

export class ConnectionManager {
	private status: ConnectionStatus = "loading";
	private outOfBalancePlan: OutOfBalancePlan | null = null;
	private clientLimitPrompt: ClientLimitPrompt | null = null;
	private callbacks: ConnectionManagerCallbacks;
	private send: BackgroundSendFn;
	private operationLock = false;
	private destroyed = false;
	// the background's live messages that arrive while reattach reads the kept
	// report: they are newer, so they apply after it
	private reportsDuringReattach: unknown[] | null = null;
	private readonly onBackgroundMessage = (message: unknown): void => {
		this.backgroundMessage(message);
	};

	constructor(
		callbacks: ConnectionManagerCallbacks,
		send: BackgroundSendFn = (message) => chrome.runtime.sendMessage(message),
	) {
		this.callbacks = callbacks;
		this.send = send;
		chrome.runtime.onMessage?.addListener(this.onBackgroundMessage);
	}

	getStatus(): ConnectionStatus {
		return this.status;
	}

	// ── public API ─────────────────────────────────────────────────────────────

	// Connects at `location` (best available without one): the background
	// applies the install's client, or replaces it at a new location, and
	// answers once the first check after it ends; Connecting until then. A
	// failure shows the proxy as the background says it stands: a location
	// change that failed can leave the previous proxy set, which is still
	// connected.
	async connect(location?: ConnectLocation): Promise<ConnectResult> {
		if (this.operationLock || this.destroyed) return "skipped";
		this.operationLock = true;
		this.show("connecting");
		this.callbacks.onError(null);
		this.callbacks.onSignInRequired?.(false);
		try {
			let answer: BackgroundAnswer;
			try {
				answer = (await this.send({ type: "POPUP_CONNECT", location: location ?? null })) as BackgroundAnswer;
			} catch (err) {
				answer = { success: false, error: err instanceof Error ? err.message : undefined };
			}
			if (this.destroyed) return "skipped";
			if (answer?.success) {
				if (answer.health === undefined) {
					// an older background, which answers before any check
					this.show("connected");
				} else {
					await this.showCheckEnd(answer.health, parseView(answer.view) ?? OWN_VIEW);
				}
				this.callbacks.onProxyChange(null);
				return answer.health === "pro_required" ? "pro_required" : "connected";
			}
			const view = parseView(answer?.view);
			const refusal = refusalOfCode(answer?.code) ?? (view && isControlRefusal(view.control) ? view.control : null);
			if (refusal) {
				this.showBlocked(refusal, view?.intent ?? false);
				return "blocked";
			}
			// no error: the Pro screen says it
			if (answer?.code === HOSTED_PROXIES_REFUSAL.code) {
				this.showView(view, null);
				return "pro_required";
			}
			// the server's own reason when it refused (a plan limit, a rate limit);
			// the background's own failures read as the popup's translated one
			const signInRequired = answer?.code === SIGN_IN_REQUIRED;
			const reason = signInRequired
				? getMessage("api_error_sign_in_again")
				: (!OWN_FAILURE_CODES.includes(answer?.code ?? "") && answer?.error) ||
					getMessage("extension_connect_failed");
			this.callbacks.onSignInRequired?.(signInRequired);
			if (view?.enabled) {
				this.showView(view, await this.readHeldReport());
				this.callbacks.onError(reason);
				return "kept";
			}
			this.show("error");
			this.callbacks.onError(reason);
			return "failed";
		} finally {
			this.operationLock = false;
		}
	}

	// Takes the proxy off; the install's client stays for the next connect.
	async disconnect(): Promise<void> {
		await this.end("POPUP_DISCONNECT");
	}

	// Logout: takes the proxy off and removes the install's client.
	async endSession(): Promise<void> {
		await this.end("POPUP_END_SESSION");
	}

	// The popup opened: shows the connection as the background last saw it,
	// the way a popup open all along shows it, and provisions nothing. `view` is
	// the proxy as GET_VPN_STATE reports it (a boolean: whether the browser is
	// set to the proxy), null when the background could not say. A proxy that
	// is set is Connected, unless the health check's last report is that it does
	// not answer (waiting), or that the account is out of balance; a setting
	// another extension or policy holds shows that. A
	// popup opened mid-outage waits for no check, but one opened during the
	// first check after a connect shows Connecting until that check ends.
	async reattach(view: ProxyView | boolean | null): Promise<void> {
		if (this.destroyed || this.operationLock || this.reportsDuringReattach) return;
		const live: unknown[] = [];
		this.reportsDuringReattach = live;
		const [report, checking] = await Promise.all([this.readHeldReport(), this.readConnectCheck()]);
		this.reportsDuringReattach = null;
		if (this.destroyed) return;
		const proxyView: ProxyView | null =
			typeof view === "boolean" ? { enabled: view, control: view ? "ours" : "available", intent: view } : view;
		// a connect, or a live report, since the popup opened is newer
		if (!this.operationLock && this.status === "loading") {
			if (checking && proxyView?.enabled && !isControlRefusal(proxyView.control)) {
				// the check's end is newer than any report that came meanwhile
				await this.awaitConnectCheck(proxyView);
				return;
			}
			this.showView(proxyView, report);
		}
		for (const message of live) {
			this.backgroundMessage(message);
		}
	}

	destroy(): void {
		this.destroyed = true;
		chrome.runtime.onMessage?.removeListener(this.onBackgroundMessage);
	}

	// ── helpers ───────────────────────────────────────────────────────────────

	private async readHeldReport(): Promise<HeldReport> {
		try {
			return await proxyHealthReportWithPlan();
		} catch {
			// unread: the proxy state alone decides
			return null;
		}
	}

	private async readConnectCheck(): Promise<boolean> {
		try {
			return await connectCheckPending();
		} catch {
			// unread: as if none ran
			return false;
		}
	}

	// Connecting, until the background answers how the first check after a
	// connect ended (background/index.ts POPUP_CONNECT_CHECK). A background that
	// cannot be asked leaves `view` and the kept report to decide.
	private async awaitConnectCheck(view: ProxyView): Promise<void> {
		this.operationLock = true;
		this.show("connecting");
		try {
			let answer: BackgroundAnswer;
			try {
				answer = (await this.send({ type: "POPUP_CONNECT_CHECK" })) as BackgroundAnswer;
			} catch {
				answer = undefined;
			}
			if (this.destroyed) return;
			await this.showCheckEnd(answer?.health, parseView(answer?.view) ?? view);
		} finally {
			this.operationLock = false;
		}
	}

	// How the first check after a connect ended: Connected when a probe passed;
	// otherwise the proxy as it stands, with the report the check kept: waiting
	// for a provider while it does not answer yet, the out-of-data alert, the
	// device limit, or Connected when it kept none (no check ran).
	private async showCheckEnd(health: unknown, view: ProxyView): Promise<void> {
		if (health === "healthy") {
			this.show("connected");
			return;
		}
		const held = await this.readHeldReport();
		if (this.destroyed) return;
		this.showView(view, held ?? (health === "unanswered" ? { report: "unanswered", plan: null } : null));
	}

	private async end(type: "POPUP_DISCONNECT" | "POPUP_END_SESSION"): Promise<void> {
		if (this.destroyed) return;
		// out of data, the alert stays without the proxy: its links load now;
		// so does the device-limit notice
		const outOfBalance = this.status === "out_of_balance" ? this.outOfBalancePlan : null;
		const clientLimit = this.status === "client_limit" ? this.clientLimitPrompt : null;
		this.operationLock = true;
		let answer: BackgroundAnswer;
		try {
			answer = (await this.send({ type })) as BackgroundAnswer;
		} catch {
			// the background tears down on its own state; nothing here to retry
		} finally {
			this.operationLock = false;
		}
		const view = parseView(answer?.view);
		if (view && isControlRefusal(view.control)) {
			this.showBlocked(view.control, view.intent);
		} else {
			this.show("idle");
		}
		this.callbacks.onError(null);
		if (outOfBalance && type === "POPUP_DISCONNECT") {
			this.callbacks.onOutOfBalance?.({ plan: outOfBalance, held: false });
		}
		if (clientLimit && type === "POPUP_DISCONNECT") {
			this.callbacks.onClientLimit?.({ prompt: clientLimit, held: false });
		}
		this.callbacks.onProxyChange(null);
		this.destroy();
	}

	// the proxy as the background reported it, with the health check's kept report
	private showView(view: ProxyView | null, held: HeldReport): void {
		if (view && isControlRefusal(view.control)) {
			this.showBlocked(view.control, view.intent);
			return;
		}
		if (view?.enabled) {
			if (held?.report === "unreachable" || held?.report === "unanswered") {
				this.show("waiting");
			} else if (held?.report === "out_of_balance") {
				this.showOutOfBalance(held.plan ?? "free");
			} else if (held?.report === "client_limit") {
				this.showClientLimit(held.prompt ?? "remove_client");
			} else {
				this.show("connected");
			}
			return;
		}
		// no proxy set: nothing holds the browser's traffic, and no report says
		// otherwise (the checks never take the proxy off)
		this.show("idle");
	}

	private showOutOfBalance(plan: OutOfBalancePlan): void {
		this.outOfBalancePlan = plan;
		this.show("out_of_balance");
		this.callbacks.onOutOfBalance?.({ plan, held: true });
	}

	private showClientLimit(prompt: ClientLimitPrompt): void {
		this.clientLimitPrompt = prompt;
		this.show("client_limit");
		this.callbacks.onClientLimit?.({ prompt, held: true });
	}

	private showBlocked(control: ProxyControlRefusal, intent: boolean): void {
		this.show("blocked");
		this.callbacks.onBlocked?.({ control, intent });
	}

	// sets the status, and ends the alerts that belong to other statuses
	private show(status: ConnectionStatus): void {
		if (status !== "out_of_balance") {
			if (this.outOfBalancePlan !== null) this.callbacks.onOutOfBalance?.(null);
			this.outOfBalancePlan = null;
		}
		if (status !== "client_limit") {
			if (this.clientLimitPrompt !== null) this.callbacks.onClientLimit?.(null);
			this.clientLimitPrompt = null;
		}
		if (status !== "blocked" && this.status === "blocked") {
			this.callbacks.onBlocked?.(null);
		}
		this.setStatus(status);
	}

	// what the background tells an open popup: the health check's reports
	// (utils/proxy-health.ts), who holds the proxy setting when that changes
	// (background/index.ts PROXY_CONTROL), and that it connected again by itself
	// (bridge/background.ts followHostedProxiesInternal)
	private backgroundMessage(message: unknown): void {
		if (this.destroyed) return;
		const { type } = (message ?? {}) as { type?: unknown };
		if (type !== "PROXY_HEALTH" && type !== "PROXY_CONTROL" && type !== PROXY_RESUMED_MESSAGE) return;
		if (this.reportsDuringReattach) {
			this.reportsDuringReattach.push(message);
			return;
		}
		// a connect or disconnect in progress shows its own outcome
		if (this.operationLock) return;
		if (type === "PROXY_CONTROL") {
			this.controlChanged(parseView((message as { view?: unknown }).view));
			return;
		}
		if (type === PROXY_RESUMED_MESSAGE) {
			this.showView(parseView((message as { view?: unknown }).view) ?? OWN_VIEW, null);
			this.callbacks.onError(null);
			return;
		}
		const { outcome, plan, prompt } = message as { outcome?: unknown; plan?: unknown; prompt?: unknown };
		this.showReport(outcome, parsePlan(plan), parseClientLimitPrompt(prompt));
	}

	private showReport(outcome: unknown, plan: OutOfBalancePlan | null, prompt: ClientLimitPrompt | null = null): void {
		if (outcome === "unreachable" || outcome === "unanswered") {
			this.show("waiting");
			this.callbacks.onError(null);
		} else if (outcome === "out_of_balance") {
			this.showOutOfBalance(plan ?? "free");
			this.callbacks.onError(null);
		} else if (outcome === "client_limit") {
			this.showClientLimit(prompt ?? "remove_client");
			this.callbacks.onError(null);
		} else if (outcome === "pro_required") {
			// the proxy came off (bridge/background.ts endRefusedInternal)
			this.show("idle");
			this.callbacks.onError(null);
		} else if (
			outcome === "healthy" &&
			(this.status === "waiting" || this.status === "out_of_balance" || this.status === "client_limit")
		) {
			this.show("connected");
			this.callbacks.onError(null);
		} else if (outcome === "failing" && this.status === "out_of_balance") {
			// data is back while the proxy still fails: as any failure the checks
			// have not given up on, the proxy is set
			this.show("connected");
		}
	}

	// another extension took the proxy setting, or gave it back
	private controlChanged(view: ProxyView | null): void {
		if (!view) return;
		if (isControlRefusal(view.control)) {
			this.showBlocked(view.control, view.intent);
			this.callbacks.onError(null);
			return;
		}
		if (this.status !== "blocked") return;
		// free again: the proxy as it is now, this extension's own if it came back
		void this.readHeldReport().then((held) => {
			if (!this.destroyed && !this.operationLock && this.status === "blocked") {
				this.showView(view, held);
			}
		});
	}

	private setStatus(s: ConnectionStatus): void {
		if (this.status === s) return;
		this.status = s;
		this.callbacks.onStatusChange(s);
	}
}
