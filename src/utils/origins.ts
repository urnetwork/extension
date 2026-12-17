// The page origins the app bridge serves (bridge/content.ts, bridge/background.ts,
// bridge/device-rpc.ts), and the content-script matches the manifest injects the
// bridge with (manifest.config.ts). Both come from here so they cannot drift.
//
// A release build serves exactly APP_ORIGINS: an origin is compared whole
// (scheme, host and port), never as a suffix, so no subdomain, other port or
// plain-http copy passes. Only the ur.io app talks to the bridge (the client
// manager on manager.bringyour.com does not; the extension's SSO there goes
// through chrome.identity, not the bridge).
//
// Local development of the ur.io app (http://localhost, any port) is served only
// by a dev build: the vite dev server (`npm run dev`, command "serve"), which a
// release never runs (Makefile: `npm run build`). The flag is a build constant
// (__EXTENSION_DEV_BUILD__, utils/dev-build.ts), so nothing at run time can turn
// it on, and a release build fails when a dev origin reaches its manifest
// (vite.config.ts, devOriginsIn).
//
// manifest.config.ts imports this file at build time, so it reads no build
// constant and no browser api.

export const APP_ORIGINS: readonly string[] = Object.freeze(["https://ur.io"]);

// local ur.io development, dev builds only
const DEV_APP_PROTOCOL = "http:";
const DEV_APP_HOSTNAME = "localhost";
const DEV_APP_MATCH = "http://localhost/*";

// Hosts that exist only on a developer's machine or a private network, and
// plain http. Any of them in a release manifest is a dev origin that shipped.
// Private addresses count only after "//" or a space (a url or a CSP token), so
// a version number is never one.
const DEV_ORIGIN_PATTERN =
	/localhost|ngrok|\b0\.0\.0\.0\b|\[::1?\]|http:\/\/|(?:\/\/|\s)(?:127|10)\.\d+\.\d+\.\d+|(?:\/\/|\s)192\.168\.\d+\.\d+|(?:\/\/|\s)172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+/gi;

/** The bridge content script's manifest matches. */
export function appBridgeMatches(devBuild: boolean): string[] {
	const matches = APP_ORIGINS.map((origin) => `${origin}/*`);
	if (devBuild) matches.push(DEV_APP_MATCH);
	return matches;
}

/** Whether a page origin (or a url on it) is one the bridge serves. */
export function isAppOrigin(originOrUrl: string | undefined | null, devBuild: boolean): boolean {
	if (typeof originOrUrl !== "string" || !originOrUrl) return false;
	let url: URL;
	try {
		url = new URL(originOrUrl);
	} catch {
		return false;
	}
	if (APP_ORIGINS.includes(url.origin)) return true;
	return devBuild && url.protocol === DEV_APP_PROTOCOL && url.hostname === DEV_APP_HOSTNAME;
}

/** The part of a runtime sender the bridge reads. */
export type BridgeSender = {
	origin?: string;
	url?: string;
	frameId?: number;
};

/**
 * Whether a content-script port comes from a page the bridge serves: the
 * sender's origin (or, from a browser that reports none, its url's) is an app
 * origin, a url it also reports agrees, and the frame is the top one (the
 * bridge runs in no other, manifest all_frames: false).
 */
export function isAllowedSender(sender: BridgeSender | undefined | null, devBuild: boolean): boolean {
	if (!sender) return false;
	if (sender.frameId !== undefined && sender.frameId !== 0) return false;
	const hasOrigin = typeof sender.origin === "string" && sender.origin !== "";
	const hasUrl = typeof sender.url === "string" && sender.url !== "";
	if (!hasOrigin && !hasUrl) return false;
	if (hasOrigin && !isAppOrigin(sender.origin, devBuild)) return false;
	if (hasUrl && !isAppOrigin(sender.url, devBuild)) return false;
	return true;
}

/** The dev origins found in a release artifact's text (a manifest, a CSP). */
export function devOriginsIn(text: string): string[] {
	const found = new Set<string>();
	for (const match of text.matchAll(new RegExp(DEV_ORIGIN_PATTERN))) found.add(match[0].trim());
	return [...found];
}
