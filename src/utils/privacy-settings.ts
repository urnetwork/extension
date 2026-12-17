// The browser's privacy settings the extension holds while its proxy is set
// (owner, 2026-12-17: "Submit, add WebRTC fix").
//
// A proxy carries the browser's requests, not WebRTC. Until 2026-12-17 a page
// could open an RTCPeerConnection while the extension was connected and read
// the real IPv4 address and the ISP's IPv6 address from its ICE candidates:
// STUN over UDP left by the browser's own route. So while the extension's
// proxy is set, WebRTC is held to the proxy:
// - Chromium: webRTCIPHandlingPolicy "disable_non_proxied_udp". No UDP that
//   does not go through a proxy (Chromium's proxies carry no UDP, so no STUN
//   and no host candidates), and TCP only through the browser's proxy.
// - Firefox: webRTCIPHandlingPolicy "proxy_only". Firefox's
//   "disable_non_proxied_udp" forces the proxy only for a document that was
//   itself loaded through a proxy (PeerConnectionImpl::ShouldForceProxy reads
//   the document channel's isProxyUsed). A tab loaded before the connect, or
//   an about:blank or data: frame that a page makes, kept direct UDP.
//   "proxy_only" holds every document.
// - Firefox also: networkPredictionEnabled false. Firefox turns DNS prefetch
//   off by itself only for a manual proxy (network.proxy.type 1,
//   DNSServiceBase::ReadPrefs), never for an extension's proxy.onRequest, so
//   the local resolver saw the hosts of a page's links while connected.
//   Chromium skips the preresolve when a proxy applies
//   (PreconnectManagerImpl, direct_only), so it keeps its prediction.
//
// Releasing a setting clears the extension's value (clear()), so whatever was
// in effect before applies again: the browser's default, the user's own
// choice, or another extension's. The browser drops the extension's values
// itself when the extension is disabled or removed. The background releases
// them at every start that finds no proxy of its own set
// (utils/proxy-manager.ts restoreState), so a background that stopped between
// the proxy's release and theirs leaves no restriction behind.
//
// Another extension can hold the WebRTC setting with priority, or policy can
// fix it. The proxy still connects, the extension's value waits under the
// other one (it applies once that goes), and the popup says that sites can
// still see the real IP address through WebRTC (readWebRtcProtection,
// popup/components/ConnectScreen.tsx). Its own module, free of the proxy
// manager, so the popup reads the types and message names alone.
import { controlOf, type ProxyControl } from "./proxy-control";
import type { FirefoxGlobal } from "../types/firefox-webext";

// What WebRTC is held to while connected, as the popup shows it:
// - protected: the value in effect keeps WebRTC to the proxy (the extension's
//   own, or another extension's that is as strict);
// - other_extension: another extension holds the setting, with priority, at
//   a value that lets WebRTC leave by the browser's own route;
// - policy: policy fixes the setting at such a value;
// - unavailable: the browser has no such setting, or did not take the
//   extension's value.
export type WebRtcProtection = "protected" | "other_extension" | "policy" | "unavailable";

const PROTECTIONS: readonly WebRtcProtection[] = ["protected", "other_extension", "policy", "unavailable"];

// the popup's request for the protection (background/index.ts)
export const GET_WEBRTC_PROTECTION = "GET_WEBRTC_PROTECTION";
// the background's message to an open popup when the setting changes hands
export const WEBRTC_PROTECTION_CHANGED = "WEBRTC_PROTECTION";

/** The protection a message carries, or null when it carries none. */
export function parseWebRtcProtection(value: unknown): WebRtcProtection | null {
	return PROTECTIONS.includes(value as WebRtcProtection) ? (value as WebRtcProtection) : null;
}

// The values held while connected, per browser
export const CHROMIUM_WEBRTC_POLICY = "disable_non_proxied_udp";
export const FIREFOX_WEBRTC_POLICY = "proxy_only";

// A browser setting (chrome.types.ChromeSetting; Firefox's types.Setting), in
// the callback form both browsers take, as utils/proxy-manager.ts reads the
// proxy setting
type BrowserSetting = {
	get(details: { incognito?: boolean }, callback: (details?: { value?: unknown; levelOfControl?: unknown }) => void): void;
	set(details: { value: unknown; scope?: "regular" }, callback?: () => void): void;
	clear(details: { scope?: "regular" }, callback?: () => void): void;
	onChange?: { addListener(listener: () => void): void };
};

type HeldSetting = { name: string; setting: BrowserSetting | null; value: unknown };

function isFirefox(): boolean {
	return Boolean((globalThis as FirefoxGlobal).browser?.proxy?.onRequest);
}

function networkSettings(): Record<string, BrowserSetting | undefined> | null {
	const privacy = (globalThis as { chrome?: { privacy?: { network?: unknown } } }).chrome?.privacy;
	return (privacy?.network as Record<string, BrowserSetting | undefined> | undefined) ?? null;
}

/** The WebRTC value the extension holds while connected, in this browser. */
export function webRtcPolicyWhileConnected(): string {
	return isFirefox() ? FIREFOX_WEBRTC_POLICY : CHROMIUM_WEBRTC_POLICY;
}

// each setting the extension holds while connected, with its value
function heldSettings(): HeldSetting[] {
	const network = networkSettings();
	const held: HeldSetting[] = [
		{
			name: "webRTCIPHandlingPolicy",
			setting: network?.webRTCIPHandlingPolicy ?? null,
			value: webRtcPolicyWhileConnected(),
		},
	];
	if (isFirefox()) {
		held.push({
			name: "networkPredictionEnabled",
			setting: network?.networkPredictionEnabled ?? null,
			value: false,
		});
	}
	return held;
}

function lastErrorMessage(): string | null {
	const error = chrome.runtime.lastError;
	return error ? (error.message ?? "privacy setting error") : null;
}

// calls one of a setting's methods and settles once its callback ran; a
// browser that rejects the details throws at once
function call<T>(run: (done: (result: T) => void) => void): Promise<T> {
	return new Promise((resolve, reject) => {
		try {
			run((result) => {
				const error = lastErrorMessage();
				if (error) {
					reject(new Error(error));
					return;
				}
				resolve(result);
			});
		} catch (err) {
			reject(err);
		}
	});
}

async function readSetting(setting: BrowserSetting): Promise<{ control: ProxyControl; value: unknown }> {
	const details = await call<{ value?: unknown; levelOfControl?: unknown } | undefined>((done) =>
		setting.get({}, done),
	);
	return { control: controlOf(details?.levelOfControl), value: details?.value };
}

/**
 * Holds every setting at its connected value. Never throws: a setting the
 * browser lacks, or one that does not take the value, is logged, the proxy
 * stays connected, and the popup says what WebRTC is left with
 * (readWebRtcProtection).
 */
export async function holdPrivacySettings(): Promise<void> {
	for (const held of heldSettings()) {
		if (!held.setting) {
			console.error(`privacy.network.${held.name} is not available; it is not held while connected`);
			continue;
		}
		const setting = held.setting;
		try {
			await call<void>((done) => setting.set({ value: held.value, scope: "regular" }, () => done()));
		} catch (err) {
			console.error(`Failed to hold privacy.network.${held.name} while connected:`, err);
		}
	}
}

/**
 * Clears the extension's value of every setting it holds while connected, so
 * the value in effect before applies again. Never throws.
 */
export async function releasePrivacySettings(): Promise<void> {
	for (const held of heldSettings()) {
		const setting = held.setting;
		if (!setting) continue;
		try {
			await call<void>((done) => setting.clear({ scope: "regular" }, () => done()));
		} catch (err) {
			console.error(`Failed to release privacy.network.${held.name}:`, err);
		}
	}
}

/**
 * What the browser's WebRTC setting holds WebRTC to now. Meant for a
 * connected browser: the popup asks while the extension's proxy is set.
 */
export async function readWebRtcProtection(): Promise<WebRtcProtection> {
	const setting = networkSettings()?.webRTCIPHandlingPolicy;
	if (!setting) return "unavailable";
	let reading: { control: ProxyControl; value: unknown };
	try {
		reading = await readSetting(setting);
	} catch {
		return "unavailable";
	}
	// the extension's value, or another extension's that is the same
	if (reading.value === webRtcPolicyWhileConnected()) return "protected";
	if (reading.control === "other_extension" || reading.control === "policy") return reading.control;
	// the extension's own value did not take
	return "unavailable";
}

/**
 * Calls `listener` when the WebRTC setting changes (another extension takes
 * it, or gives it back). Chromium only: Firefox has no onChange for its
 * settings, and its popup reads the protection when it opens.
 */
export function onWebRtcSettingChange(listener: () => void): void {
	try {
		networkSettings()?.webRTCIPHandlingPolicy?.onChange?.addListener(listener);
	} catch {
		// a browser that declares the event and does not implement it
	}
}
