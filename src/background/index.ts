import { proxyManager } from "../utils/proxy-manager";
import {
	checkAfterConnect,
	connectCheckOutcome,
	requestHealthCheck,
	type ProxyHealthOutcome,
	type ProxyHealthTrigger,
} from "../utils/proxy-health";
import { concernsNotifications } from "../utils/alerts-permission";
import {
	DATA_PLAN_ALERTS_ALARM,
	DATA_PLAN_ALERTS_MESSAGE,
	DATA_PLAN_ALERTS_PERIOD_MINUTES,
} from "../utils/data-plan-alerts";
import { backgroundDataPlanAlertsDeps, dataPlanAlerts, runDataPlanAlerts } from "../utils/data-plan-alerts-check";
import { OUT_OF_DATA_OFFER_MESSAGE } from "../utils/out-of-data-offer";
import { outOfDataOffer } from "../utils/out-of-data-offer-issue";
import { getMessage, uiLanguage } from "../utils/i18n";
import {
	connectFromPopup,
	disconnectFromPopup,
	endFromPopup,
	endRefusedProxy,
	handleExtensionLocationChange,
	hostedProxiesAtBrowserStart,
	hostedProxiesForPopup,
	initBridge,
	migrateLegacyMultiIp,
	migrateToOwnSignIn,
	openProForPopup,
	proStepShownForPopup,
	proxyViewForPopup,
	signInWithCode,
} from "../bridge/background";
import { HOSTED_PROXIES_MESSAGE, tellHostedProxiesEnded } from "../utils/hosted-proxies";
import { OPEN_PRO_MESSAGE, PRO_STEP_SHOWN_MESSAGE } from "../utils/pro-step";
import type { ConnectLocation } from "../utils/sdk-types";
import { initDeviceRpcBridge } from "../bridge/device-rpc";
import { initBurner } from "../burner/background";
import { startSsoFlow } from "../utils/sso";
import type { FirefoxGlobal } from "../types/firefox-webext";
import type { CodeSignInAnswer } from "../utils/code-sign-in";
import { moveStoredSignIn } from "../utils/network-credential";
import { POPUP_CODE_SIGN_IN } from "../utils/own-sign-in";
import { isExtensionPageSender } from "../utils/extension-sender";
import {
	GET_WEBRTC_PROTECTION,
	WEBRTC_PROTECTION_CHANGED,
	onWebRtcSettingChange,
	readWebRtcProtection,
} from "../utils/privacy-settings";

const HEALTH_ALARM_NAME = "node-health-check";

// Firefox: the proxy listener, registered here in the background's first turn,
// before anything awaits. Only a listener registered at the top level is
// persistent: Firefox wakes a suspended background for it and holds each
// request until it answers, and it answers once the saved connection is read
// (utils/proxy-manager.ts registerFirefoxListener). Before 2026-12-16 it was
// added only after that read, so a suspended or restarting background let a
// connected browser's requests go by the browser's own settings. No-op on
// Chromium, whose proxy setting outlives the service worker.
proxyManager.registerFirefoxListener();

// An older version's stored network token, first of all, also signed out or
// offline (utils/network-credential.ts). The two events start the background
// for it as the update is installed and as the browser starts, whatever else
// would.
function moveSignIn(): void {
	moveStoredSignIn().catch((err) => {
		console.error("Failed to move the stored sign-in:", err);
	});
}
moveSignIn();
chrome.runtime.onInstalled.addListener(moveSignIn);
chrome.runtime.onStartup.addListener(moveSignIn);

// app content-channel bridge (ur.io app ↔ extension)
initBridge();
initDeviceRpcBridge();

// Burner in web pages: nothing of it runs before the person presses Connect Burner
initBurner();

function isFirefox(): boolean {
	return Boolean((globalThis as FirefoxGlobal).browser?.proxy?.onRequest);
}

// Register Firefox proxy error listener
const firefoxProxy = (globalThis as FirefoxGlobal).browser?.proxy;
if (firefoxProxy?.onError) {
	firefoxProxy.onError.addListener((error: { message: string }) => {
		console.error("Firefox proxy error:", error.message);
		triggerEarlyHealthCheck();
	});
}

// Register Chrome proxy error listener
if (!isFirefox() && chrome.proxy?.onProxyError) {
	chrome.proxy.onProxyError.addListener((details) => {
		console.error("Chrome proxy error:", details.error, details.details);
		triggerEarlyHealthCheck();
	});
}

// Chromium: another extension can take the proxy setting, or give it back,
// while the popup is open; the popup shows who holds it
// (utils/connection-manager.ts PROXY_CONTROL)
if (!isFirefox() && chrome.proxy?.settings?.onChange) {
	chrome.proxy.settings.onChange.addListener(() => {
		proxyViewForPopup()
			.then((view) => chrome.runtime.sendMessage({ type: "PROXY_CONTROL", view }))
			.catch(() => {});
	});
}

// Chromium: another extension can take the WebRTC setting, or give it back,
// while the popup is open; the popup says when sites can see the real IP
// address through WebRTC (utils/privacy-settings.ts). Firefox has no such
// event, and its popup reads the setting when it opens.
onWebRtcSettingChange(() => {
	readWebRtcProtection()
		.then((protection) => chrome.runtime.sendMessage({ type: WEBRTC_PROTECTION_CHANGED, protection }))
		.catch(() => {});
});

// ── Health check system ───────────────────────────────────────────────────────

// A check never changes the proxy. One that found the server refusing it,
// because hosted proxies are part of Pro, has it taken off here, and the user
// told (bridge/background.ts endRefusedProxy).
async function followOutcome(outcome: ProxyHealthOutcome | null): Promise<void> {
	if (outcome === "pro_required") {
		await endRefusedProxy();
	}
}

// One check at a time, and a burst of proxy errors counts once
// (utils/proxy-health.ts requestHealthCheck).
function healthCheck(trigger: ProxyHealthTrigger): void {
	requestHealthCheck(trigger)
		.then(followOutcome)
		.catch((err) => {
			console.error(`Health check (${trigger}) failed:`, err);
		});
}

function triggerEarlyHealthCheck(): void {
	healthCheck("proxy_error");
}

// Set up recurring health check alarm
chrome.alarms.create(HEALTH_ALARM_NAME, { periodInMinutes: 1 });

// ── Data and plan alerts ──────────────────────────────────────────────────────

// Low data and Pro ending (utils/data-plan-alerts.ts): their notifications,
// where the browser already allows them, on an alarm of their own.
function dataPlanAlertsCheck(): void {
	runDataPlanAlerts(backgroundDataPlanAlertsDeps(getMessage, uiLanguage)).catch((err) => {
		console.error("Data and plan alerts check failed:", err);
	});
}

chrome.alarms.create(DATA_PLAN_ALERTS_ALARM, { periodInMinutes: DATA_PLAN_ALERTS_PERIOD_MINUTES });

chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name === HEALTH_ALARM_NAME) {
		healthCheck("scheduled");
		// a page that could not open when the proxy came off, tried again
		tellHostedProxiesEnded().catch(() => {});
	} else if (alarm.name === DATA_PLAN_ALERTS_ALARM) {
		dataPlanAlertsCheck();
	}
});

// The user turned alerts on in the popup (utils/alerts-permission.ts). The
// popup can close while the browser asks, so the grant is acted on here: a
// check now, which posts the notification of an out-of-data episode in
// progress (utils/proxy-health.ts), and of low data or a Pro ending
// (utils/data-plan-alerts.ts), rather than at the next scheduled one.
// Registered at the top level, so the event wakes the background.
chrome.permissions?.onAdded?.addListener((permissions) => {
	if (concernsNotifications(permissions)) {
		healthCheck("scheduled");
		dataPlanAlertsCheck();
	}
});

// what a failed popup request answers with: the error, its code, and the proxy
// as it stands after the failure (a failed connect can leave the proxy set)
async function popupFailure(error: unknown, code: unknown): Promise<Record<string, unknown>> {
	return {
		success: false,
		error: typeof error === "string" ? error : undefined,
		code: typeof code === "string" ? code : undefined,
		view: await proxyViewForPopup().catch(() => undefined),
	};
}

// a thrown error's message and code (utils/proxy-manager.ts ProxyControlError)
function thrownFailure(err: unknown): Promise<Record<string, unknown>> {
	const failure = err as { message?: unknown; code?: unknown } | null;
	return popupFailure(failure?.message, failure?.code);
}

// The end of the first check after a connect, as the popup shows it
// (utils/connection-manager.ts): its outcome, null when none ran or it failed,
// and the proxy as it stands then.
async function connectCheckAnswer(health: Promise<ProxyHealthOutcome | null>): Promise<Record<string, unknown>> {
	const outcome = await health.catch((err) => {
		console.error("Health check (connect) failed:", err);
		return null;
	});
	// before the view: the popup shows the proxy as it then stands
	await followOutcome(outcome).catch((err) => {
		console.error("Failed to take off a proxy the server refuses:", err);
	});
	return { health: outcome, view: await proxyViewForPopup().catch(() => undefined) };
}

// ── Startup ───────────────────────────────────────────────────────────────────

// An older version's kill switch setting. The extension has no kill switch
// (owner, 2026-12-16): while connected the proxy holds the browser's traffic
// whatever it said, and the extension cannot block a browser it does not
// proxy, so the setting decided nothing. Removed at every start, so no stored
// value outlives the toggle that set it.
export const LEGACY_KILL_SWITCH_KEY = "kill_switch_enabled";
chrome.storage.local.remove(LEGACY_KILL_SWITCH_KEY).catch((err) => {
	console.error("Failed to remove the old kill switch setting:", err);
});

// Restore the saved proxy, then replace an older version's multi-IP pool with
// the install's one client (bridge/background.ts migrateLegacyMultiIp), then
// move an install that still holds ur.io's token, or stored its own, to a new
// session of its own (migrateToOwnSignIn: once, with tries on a backoff).
function restoreThenMigrate(): void {
	proxyManager
		.restoreState()
		.catch((err) => {
			console.error("Failed to restore proxy state on startup:", err);
		})
		.then(() => migrateLegacyMultiIp())
		.catch((err) => {
			console.error("Failed to replace the multi-IP pool:", err);
		})
		.then(() => migrateToOwnSignIn())
		.catch((err) => {
			console.error("Failed to move to a sign-in of the extension's own:", err);
		});
}

// Firefox: restore proxy listener immediately — no need to wait for Chrome's
// proxy.settings.get() to settle. The 2-second delay only benefits Chrome.
if ((globalThis as FirefoxGlobal).browser?.proxy?.onRequest) {
	restoreThenMigrate();
} else {
	setTimeout(restoreThenMigrate, 2_000);
}

// The browser started with a saved connection: a proxy that is in question,
// because hosted proxies are part of Pro, is asked about at once
// (bridge/background.ts hostedProxiesAtBrowserStart). Any other is checked on
// the schedule, as ever.
chrome.runtime.onStartup?.addListener(() => {
	hostedProxiesAtBrowserStart().catch((err) => {
		console.error("Failed to read the hosted proxies at the browser's start:", err);
	});
});

// SSO's page hands back a sign-in code, which signs the extension in with a
// session of its own, as the popup's code entry does (bridge/background.ts
// signInWithCode: the redemption's request id and the typed refusals).
async function completeSsoLogin(code: string): Promise<CodeSignInAnswer> {
	const answer = await signInWithCode(code);
	if (!answer.success) {
		console.error("SSO code-login failed:", answer.code ?? answer.error);
	}
	return answer;
}

// ── Internal SSO handler ─────────────────────────────────────────────────────
// The popup's only: a content script's message is not answered
// (utils/extension-sender.ts).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!isExtensionPageSender(sender)) return false;
	if (message.type === "START_SSO") {
		startSsoFlow()
			.then(async (result) => {
				if (!result) {
					sendResponse({ success: false, error: "SSO flow failed" });
					return;
				}
				// a refusal answers its code: the popup says the session cap's
				// (utils/code-sign-in.ts)
				const answer = await completeSsoLogin(result.code);
				sendResponse(
					answer.success
						? { success: true }
						: { success: false, code: answer.code, error: answer.error },
				);
			})
			.catch((err: Error) => {
				console.error("SSO flow failed:", err);
				sendResponse({ success: false, error: err.message });
			});
		return true;
	}

	// The popup's code entry (utils/code-sign-in.ts): the code is redeemed here,
	// so a popup that closes mid-way loses nothing.
	if (message.type === POPUP_CODE_SIGN_IN) {
		signInWithCode(typeof message.authCode === "string" ? message.authCode.trim() : "").then(
			sendResponse,
		);
		return true;
	}

	return false;
});

// ── External messages ─────────────────────────────────────────────────────────

// None (owner decision 2026-11-18). The legacy external SET_JWT, which stored a
// page's own token as the extension's sign-in, is gone with its
// externally_connectable entry (manifest.config.ts): a page can no longer
// reach the background directly, and the extension signs in only with a
// session of its own (SETUP with a sign-in code over the content-channel
// bridge, the popup's code entry, SSO; utils/own-sign-in.ts).

// ── Internal messages ─────────────────────────────────────────────────────────

// The popup's only, as the SSO handler above.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!isExtensionPageSender(sender)) return false;
	// The popup's connection (utils/connection-manager.ts): the install's one
	// client, owned here so a closed popup ends nothing (bridge/background.ts).
	if (message.type === "POPUP_CONNECT") {
		const location =
			message.location && typeof message.location === "object"
				? (message.location as ConnectLocation)
				: undefined;
		// a failure answers with the proxy as it stands: a location change that
		// failed can leave the install's previous proxy set. A connect answers
		// once its first check ends, and the popup shows Connecting until then
		// (utils/proxy-health.ts checkAfterConnect, extension#27).
		connectFromPopup(location)
			.then(async (outcome) =>
				outcome.ok
					? {
							success: true,
							session: outcome.session,
							...(await connectCheckAnswer(checkAfterConnect())),
						}
					: popupFailure(outcome.error, outcome.code),
			)
			.catch((err: Error) => {
				console.error("Failed to connect:", err);
				return thrownFailure(err);
			})
			.then(sendResponse);
		return true;
	}

	if (message.type === "POPUP_DISCONNECT" || message.type === "POPUP_END_SESSION") {
		const end = message.type === "POPUP_END_SESSION";
		(end ? endFromPopup() : disconnectFromPopup())
			.then(async (session) => ({
				success: true,
				session,
				view: await proxyViewForPopup().catch(() => undefined),
			}))
			.catch((err: Error) => {
				console.error("Failed to disconnect:", err);
				return thrownFailure(err);
			})
			.then(sendResponse);
		return true;
	}

	// A popup that opened while the first check after a connect runs shows
	// Connecting, and waits here for its end (utils/connection-manager.ts
	// reattach); with none running it is answered at once.
	if (message.type === "POPUP_CONNECT_CHECK") {
		connectCheckAnswer(connectCheckOutcome())
			.then((answer) => ({ success: true, ...answer }))
			.then(sendResponse);
		return true;
	}

	if (message.type === "GET_VPN_STATE") {
		proxyViewForPopup()
			.then((view) => sendResponse({ success: true, state: proxyManager.getState(), view }))
			.catch((err: Error) => {
				console.error("Failed to get VPN state:", err);
				sendResponse({ success: true, state: proxyManager.getState() });
			});

		return true;
	}

	// The popup changed the connect location. If an app tab is attached, the
	// change is delegated to its DeviceRemote (device-rpc, no proxy reconnect,
	// no new client); otherwise the popup connects at the location, which
	// replaces the install's client. See bridge/background.ts.
	if (message.type === "CHANGE_LOCATION") {
		handleExtensionLocationChange(
			typeof message.locationId === "string" ? message.locationId : null,
			typeof message.name === "string" ? message.name : undefined,
		)
			.then((r) => sendResponse({ success: true, delegated: r.delegated }))
			.catch((err: Error) => sendResponse({ success: false, error: err.message }));
		return true;
	}

	// The popup's low-data and Pro-ending banners (utils/data-plan-alerts.ts),
	// read when it opens.
	if (message.type === DATA_PLAN_ALERTS_MESSAGE) {
		dataPlanAlerts().then(sendResponse);
		return true;
	}

	// A free account's Pro offer when it ran out of data, or took the low-data
	// banner's Get Pro (utils/out-of-data-offer.ts): issues the welcome offer if
	// the network was never issued one. Here, so that a popup that closes as
	// ur.io opens loses nothing.
	if (message.type === OUT_OF_DATA_OFFER_MESSAGE) {
		outOfDataOffer().then(sendResponse);
		return true;
	}

	// The popup opened, or came back into view: the server's word on hosted
	// proxies is read, and followed (bridge/background.ts hostedProxiesForPopup).
	// The popup shows what is kept of it (utils/use-hosted-proxies.ts), and is
	// told as soon as it is known whether the word came back.
	if (message.type === HOSTED_PROXIES_MESSAGE) {
		hostedProxiesForPopup((read) => sendResponse({ success: true, read })).catch((err: Error) => {
			console.error("Failed to read the hosted proxies:", err);
			sendResponse({ success: false, read: false });
		});
		return true;
	}

	// The Pro step is in the user's view: the network's welcome offer starts now
	// (utils/pro-step.ts). The popup hears of the price from storage.
	if (message.type === PRO_STEP_SHOWN_MESSAGE) {
		void proStepShownForPopup().then(() => sendResponse({ success: true }));
		return true;
	}

	// The Pro step's button (utils/pro-step.ts). Here, since the popup closes as
	// the tab opens.
	if (message.type === OPEN_PRO_MESSAGE) {
		openProForPopup(message.resume === true)
			.catch((err: Error) => {
				console.error("Failed to open ur.io for Pro:", err);
				return false;
			})
			.then((opened) => sendResponse({ success: opened }));
		return true;
	}

	// What WebRTC is held to while connected (utils/privacy-settings.ts): the
	// popup says when another extension or policy leaves it to the browser's own
	// route.
	if (message.type === GET_WEBRTC_PROTECTION) {
		readWebRtcProtection().then((protection) => sendResponse({ success: true, protection }));
		return true;
	}

	if (message.type === "TRIGGER_HEALTH_CHECK") {
		triggerEarlyHealthCheck();
		sendResponse({ success: true });
		return true;
	}

	return false;
});
