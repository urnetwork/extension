import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crx } from "@crxjs/vite-plugin";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin } from "vite";
import zip from "vite-plugin-zip-pack";
import manifest, { isDevBuild } from "./manifest.config.js";
import { name, version } from "./package.json";
import tailwindcss from "@tailwindcss/vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { SDK_JS, sdkAliases, sdkDedupe } from "./sdk-source";
import { devOriginsIn } from "./src/utils/origins";

const isFirefox = process.env.BROWSER_TARGET === "firefox";
const outDir = isFirefox ? "dist-firefox" : "dist";

// The geolocation override's two content scripts, built outside crxjs.
//
// crxjs emits every content script as an ES module plus an async loader that
// dynamic-imports it. That is fine for the ur.io bridge, but fatal for
// geo-main.js: a MAIN-world script has no chrome.runtime to build the URL
// with, a dynamic import from the page's realm is subject to the *page's* CSP,
// and awaiting one forfeits document_start — the whole point of the patch.
// So both files are bundled here as self-contained IIFEs under fixed names,
// hidden from crxjs during the manifest transform and put back with those
// names at generateBundle.
const GEO_SCRIPTS = [
	{ entry: "src/content/geo-main.ts", fileName: "geo-main.js" },
	{ entry: "src/content/geo-config.ts", fileName: "geo-config.js" },
	// Burner's two, which no manifest names: the background registers them once the
	// person has connected Burner (src/burner/scripts.ts). Whole files for the same
	// reasons
	{ entry: "src/content/burner-fill.ts", fileName: "burner-fill.js" },
	{ entry: "src/content/burner-passkeys.ts", fileName: "burner-passkeys.js" },
];

type ContentScript = { js?: string[] };

function geoContentScripts(): Plugin {
	let held: ContentScript[] = [];

	const plugin: Plugin = {
		// enforce + position in the plugins array matter: crxjs's own post
		// plugins throw on a content script filename they did not emit, so these
		// entries have to go back last.
		name: "crx:geo-content-scripts",
		apply: "build",
		enforce: "post",
		async generateBundle() {
			for (const script of GEO_SCRIPTS) {
				const built = (await build({
					configFile: false,
					logLevel: "warn",
					build: {
						write: false,
						emptyOutDir: false,
						// unminified on purpose: this runs in every page and both
						// stores review it by eye
						minify: false,
						target: ["chrome111", "firefox128"],
						lib: {
							entry: path.resolve(__dirname, script.entry),
							formats: ["iife"],
							name: "urnetworkGeo",
							fileName: () => script.fileName,
						},
					},
				})) as unknown;
				// vite returns one result per output, and wraps them in an array
				// depending on version/config
				const results = (Array.isArray(built) ? built : [built]) as Array<{
					output?: Array<{ type: string; code?: string }>;
				}>;
				const chunk = results
					.flatMap((result) => result.output ?? [])
					.find((item) => item.type === "chunk");
				if (!chunk?.code) {
					throw new Error(`failed to bundle ${script.entry}`);
				}
				this.emitFile({ type: "asset", fileName: script.fileName, source: chunk.code });
			}
		},
	};

	// crxjs manifest hooks — not part of vite's Plugin type
	return Object.assign(plugin, {
		transformCrxManifest(crxManifest: { content_scripts?: ContentScript[] }) {
			const scripts = crxManifest.content_scripts ?? [];
			held = scripts.filter((script) =>
				(script.js ?? []).some((file) => GEO_SCRIPTS.some((geo) => geo.fileName === file)),
			);
			crxManifest.content_scripts = scripts.filter((script) => !held.includes(script));
			return crxManifest;
		},
		renderCrxManifest(crxManifest: { content_scripts?: ContentScript[] }) {
			crxManifest.content_scripts = [...(crxManifest.content_scripts ?? []), ...held];
			return crxManifest;
		},
	});
}

// A release build fails when its manifest names a dev origin (localhost, a
// private address, plain http): the bridge's matches and every other origin
// list come from utils/origins.ts, which adds local development only to the dev
// server build (manifest.config.ts isDevBuild). Checked on the manifest as
// written, crxjs's and this file's transforms included; the failure fails
// `npm run build`, and with it the release.
function releaseManifestGuard(): Plugin {
	return {
		name: "urnetwork:release-manifest-guard",
		apply: "build",
		enforce: "post",
		writeBundle(options) {
			const file = path.join(options.dir ?? outDir, "manifest.json");
			if (!fs.existsSync(file)) throw new Error(`release manifest ${file} was not written`);
			// The zip plugin reads this directory in closeBundle. Check and package the same manifest.
			if (isFirefox) {
				const script = fileURLToPath(new URL("./scripts/patch-firefox-build.js", import.meta.url));
				execFileSync(process.execPath, [script, path.dirname(file)], { stdio: "inherit" });
			}
			const found = devOriginsIn(fs.readFileSync(file, "utf8"));
			if (found.length !== 0) {
				throw new Error(`release manifest ${file} names dev origins: ${found.join(", ")}`);
			}
		},
	};
}

export default defineConfig(({ command }) => ({
	define: {
		__EXTENSION_VERSION__: JSON.stringify(version),
		// which build this is: the extension reports it as its distribution
		// (src/utils/client-info.ts)
		__EXTENSION_BROWSER_TARGET__: JSON.stringify(isFirefox ? "firefox" : "chrome"),
		// the dev server build only, never a release (utils/dev-build.ts)
		__EXTENSION_DEV_BUILD__: JSON.stringify(isDevBuild({ command })),
	},
	build: {
		outDir,
	},
	resolve: {
		alias: [
			// the sdk is consumed from the sibling checkout's source (sdk-source.ts)
			...sdkAliases,
			// elements is maintained in-repo under elements/ and consumed
			// directly from source
			{ find: "@urnetwork/elements/styles.css", replacement: path.resolve(__dirname, "elements/src/index.css") },
			{ find: "@urnetwork/elements/react", replacement: path.resolve(__dirname, "elements/src/react/index.ts") },
			{ find: "@urnetwork/elements/components", replacement: path.resolve(__dirname, "elements/src/components/index.ts") },
			{ find: "@", replacement: path.resolve(__dirname, "src") },
		],
		dedupe: sdkDedupe,
	},
	plugins: [
		react(),
		crx({ manifest }),
		viteStaticCopy({
			targets: [
				{
					// built (or checked fresh) by scripts/sync-sdk.js before every
					// build; the Licenses screen and the location list load it
					src: `${SDK_JS}/wasm/*`,
					dest: "wasm",
					// flat copy: static-copy 4 otherwise keeps the source
					// path under dest (wasm/sdk/js/wasm/)
					rename: { stripBase: true },
				},
			],
		}),
		geoContentScripts(),
		releaseManifestGuard(),
		zip({
			inDir: outDir,
			outDir: "release",
			outFileName: isFirefox
				? `crx-${name.replace("/", "-")}-${version}-firefox.zip`
				: `crx-${name.replace("/", "-")}-${version}.zip`,
			filter: (fileName) => !fileName.includes(".vite"),
		}),
		tailwindcss(),
	],
	server: {
		// the sdk source lives outside this package's root
		fs: { allow: [__dirname, SDK_JS] },
		cors: {
			origin: [/chrome-extension:\/\//],
		},
	},
}));
