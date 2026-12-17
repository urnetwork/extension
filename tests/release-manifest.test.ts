// A release build's manifest names no dev origin (localhost, a private address,
// plain http). The bridge's matches come from utils/origins.ts, which adds
// local development only to the dev server build (manifest.config.ts
// isDevBuild), and vite.config.ts fails a release build whose written manifest
// names one (devOriginsIn).
//
// The manifest is resolved the way crxjs resolves it for `vite build` (the
// release's command), for Chrome and for Firefox (tests/manifest-for.ts).
import { afterEach, expect, test, vi } from "vitest";
import { manifestFor as resolveManifest } from "./manifest-for";

// the plugin's defineManifest returns the manifest (or manifest function) it is given
vi.mock("@crxjs/vite-plugin", () => ({ defineManifest: (manifest: unknown) => manifest }));

type ContentScript = { matches?: string[]; js?: string[] };
type Manifest = { content_scripts?: ContentScript[]; externally_connectable?: unknown };

// local development and private network hosts, and plain http: none belongs in
// a store release (kept here rather than imported, so the test stands alone)
const DEV_ORIGIN = /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|http:\/\//i;

async function manifestFor(target: "chrome" | "firefox", command: "build" | "serve"): Promise<Manifest> {
	return (await resolveManifest(target, command)) as Manifest;
}

function bridgeMatches(manifest: Manifest): string[] {
	const bridge = (manifest.content_scripts ?? []).find((script) =>
		(script.js ?? []).some((file) => file.includes("bridge/content")),
	);
	return bridge?.matches ?? [];
}

afterEach(() => {
	vi.unstubAllEnvs();
});

test("a release manifest names no dev origin anywhere", async () => {
	for (const target of ["chrome", "firefox"] as const) {
		const manifest = await manifestFor(target, "build");
		const text = JSON.stringify(manifest);
		expect(text.match(DEV_ORIGIN), `${target}: ${text.match(DEV_ORIGIN)?.[0]}`).toBeNull();
	}
});

test("a release manifest injects the bridge on exactly https://ur.io", async () => {
	for (const target of ["chrome", "firefox"] as const) {
		const manifest = await manifestFor(target, "build");
		expect(bridgeMatches(manifest), target).toEqual(["https://ur.io/*"]);
		expect(manifest, target).not.toHaveProperty("externally_connectable");
	}
});

test("the dev server build adds local ur.io development to the bridge", async () => {
	const manifest = await manifestFor("chrome", "serve");
	expect(bridgeMatches(manifest)).toEqual(["https://ur.io/*", "http://localhost/*"]);
});

test("the release build's guard finds a dev origin in a manifest", async () => {
	const { devOriginsIn } = await import("../src/utils/origins");
	const shipped = JSON.stringify({
		content_scripts: [{ matches: ["https://ur.io/*", "http://localhost/*"] }],
		content_security_policy: { extension_pages: "script-src 'self'; connect-src https://ur.io 127.0.0.1:5173" },
	});
	expect(devOriginsIn(shipped)).toEqual(expect.arrayContaining(["localhost", "http://", "127.0.0.1"]));
	const release = JSON.stringify({
		version: "10.1.2.3",
		content_scripts: [{ matches: ["https://ur.io/*"] }, { matches: ["<all_urls>"] }],
		host_permissions: ["https://api.bringyour.com/*"],
		default_locale: "en",
	});
	expect(devOriginsIn(release)).toEqual([]);
});
