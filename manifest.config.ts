import { defineManifest } from "@crxjs/vite-plugin";
import type { ConfigEnv } from "vite";
import pkg from "./package.json";
import { appBridgeMatches } from "./src/utils/origins";

const isFirefox = process.env.BROWSER_TARGET === "firefox";

// the manifest literal crxjs takes (it exports the type only inside defineManifest's)
type ManifestOptions = Exclude<Parameters<typeof defineManifest>[0], Promise<unknown> | ((...args: never[]) => unknown)>;

// A dev build is the vite dev server alone (`npm run dev`); every `vite build`,
// the release's included, is not, whatever its environment (utils/origins.ts).
export function isDevBuild(env: Pick<ConfigEnv, "command">): boolean {
	return env.command === "serve";
}

// `match_origin_as_fallback` is a real MV3 content-script key (Chrome 99+,
// Firefox 128+) that crxjs's manifest types predate. Spread in so the rest of
// the literal keeps its type checking.
const matchOriginAsFallback = { match_origin_as_fallback: true };

// The manifest for a build: a release's (devBuild false) carries no dev origin
// (tests/release-manifest.test.ts; vite.config.ts fails a build whose manifest
// does).
export function extensionManifest(devBuild: boolean): ManifestOptions {
	return {
		manifest_version: 3,
		name: "URnetwork",
		version: pkg.version,
		// Device RPC lives in the extension service worker. Chrome 116 is the
		// first release where active WebSocket traffic reliably extends that
		// worker's lifetime; the bridge sends a keepalive every 20 seconds.
		...(isFirefox ? {} : { minimum_chrome_version: "116" }),
		default_locale: "en",
		icons: {
			16: "logo.png",
			32: "logo.png",
			48: "logo.png",
			128: "logo.png",
		},
		action: {
			default_icon: {
				16: "logo.png",
				32: "logo.png",
				48: "logo.png",
				128: "logo.png",
			},
			default_popup: "src/popup/index.html",
		},
		background: isFirefox
			? {
				scripts: ["src/background/index.ts"],
				type: "module",
			}
			: {
				service_worker: "src/background/index.ts",
				type: "module",
			},
		// An update that adds a required permission with a warning (notifications
		// has one) is disabled by the browser until the user accepts it, and the
		// extension's proxy setting goes with it. "privacy" is required all the
		// same (owner, 2026-12-17: "Submit, add WebRTC fix"): while connected the
		// extension holds WebRTC to the proxy, so sites cannot read the real IP
		// address through it (utils/privacy-settings.ts). An optional permission
		// would leave every user who does not grant it exposed. The update asks
		// once ("Change your privacy-related settings" on Chrome, "Read and
		// modify privacy settings" on Firefox).
		permissions: ["proxy", "storage", "alarms", "identity", "privacy"],
		// The out-of-data notification (utils/out-of-balance.ts): optional, so an
		// update asks nothing and keeps the extension enabled. Only the popup's Turn
		// on alerts asks for it, on the user's click (owner, 2026-11-11;
		// utils/alerts-permission.ts). Firefox builds from this same manifest
		// (scripts/patch-firefox-build.js leaves it as is).
		// nativeMessaging and scripting, with every site below, are Burner's: they let
		// it fill logins from the URnetwork app on the same computer. Only the popup's
		// Connect Burner asks for them (src/burner/access.ts), so an update asks
		// nothing, and without them none of Burner's scripts runs in any page.
		optional_permissions: ["notifications", "nativeMessaging", "scripting"],
		// App content-channel bridge: relays window.postMessage from the ur.io app
		// to the background over a Port. The only page↔extension channel that works
		// on Firefox too (externally_connectable is Chromium-only for web pages).
		// ur.io only; a dev build adds local ur.io development (utils/origins.ts).
		content_scripts: [
			{
				matches: appBridgeMatches(devBuild),
				js: ["src/bridge/content.ts"],
				run_at: "document_start",
				all_frames: false,
			},
			// Geolocation override (opt-in, off by default — see utils/geo-sync.ts).
			// Both files are built outside crxjs by the `crx:geo-content-scripts`
			// plugin in vite.config.ts and referenced by their final names: crxjs
			// wraps content scripts in an async dynamic-import loader, which a
			// MAIN-world script cannot use (no chrome.runtime, page CSP) and which
			// would forfeit document_start.
			{
				// MAIN is the only world the page can see. document_start so the
				// patch is in place before any page script runs; all_frames because
				// each same-origin frame is its own realm; match_origin_as_fallback
				// to reach about:blank / srcdoc / data: frames (Chrome 99+,
				// Firefox 128+ — the same floor as `world`, which our
				// strict_min_version already pins).
				matches: ["<all_urls>"],
				js: ["geo-main.js"],
				world: "MAIN",
				run_at: "document_start",
				all_frames: true,
				...matchOriginAsFallback,
			},
			{
				// ISOLATED companion: MAIN has no chrome.*, so this reads the config
				// out of chrome.storage.local and hands it over the shared DOM.
				matches: ["<all_urls>"],
				js: ["geo-config.js"],
				run_at: "document_start",
				all_frames: true,
				...matchOriginAsFallback,
			},
		],
		host_permissions: isFirefox
			? ["<all_urls>", "https://api.bringyour.com/*", "https://api-v4.bringyour.com/*"]
			: ["https://api.bringyour.com/*", "https://api-v4.bringyour.com/*"],
		// Firefox has every site as a host permission above, which its person may take
		// back; Chrome's is asked for with Burner alone
		...(isFirefox ? {} : { optional_host_permissions: ["<all_urls>"] }),
		// MV3's default extension-page CSP has no 'wasm-unsafe-eval', so the popup
		// could not compile the sdk wasm. The Licenses screen reads the license
		// list out of it (utils/licenses.ts). Otherwise the MV3 default, unchanged:
		// no remote script, no eval.
		content_security_policy: {
			extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
		},
		web_accessible_resources: [
			{
				resources: ["wasm/sdk.wasm", "wasm/wasm_exec.js"],
				matches: ["<all_urls>"],
			},
		],
		...(isFirefox
			? {
				browser_specific_settings: {
					gecko: {
						id: "urnetwork@bringyour.com",
						strict_min_version: "128.0",
						data_collection_permissions: {
							required: ["none"],
							// Burner's, asked for with Connect Burner alone: the app on the
							// same computer gets a site's address and gives a login for it
							optional: ["authenticationInfo", "browsingActivity"],
						},
					},
				},
			}
			: {}),
	};
}

export default defineManifest((env) => extensionManifest(isDevBuild(env)));
