// The manifest's permissions (owner, 2026-11-11: "accept recommendation a").
// The out-of-data notification needs the notifications permission. Made
// required, it would have reached every user, but an update that adds a
// required permission with a warning is disabled by the browser until the
// user accepts it, and the extension's proxy setting goes with it. So it is
// optional, and the popup's Turn on alerts asks for it. For Chrome and for
// Firefox (the same manifest.config.ts, BROWSER_TARGET=firefox; the Firefox
// patch script leaves both lists alone), the required permissions are the ones
// the store releases carry, and notifications is only optional.
//
// Owner, 2026-12-17 ("Submit, add WebRTC fix"): "privacy" is required. While
// connected the extension holds WebRTC to the proxy (utils/privacy-settings.ts),
// so sites cannot read the real IP address through it; an optional permission
// would leave every user who does not grant it exposed. The update asks once,
// and Chrome keeps the extension disabled until the user accepts.
//
// Burner in web pages needs nativeMessaging, scripting and every site. They are
// optional too, and only the popup's Connect Burner asks (src/burner/access.ts):
// an update of the extension asks nobody anything, and no script of Burner's is in
// the manifest.
import { afterEach, describe, expect, it, vi } from "vitest";
import { manifestFor as releaseManifestFor } from "./manifest-for";

// the plugin's defineManifest returns the manifest it is given
vi.mock("@crxjs/vite-plugin", () => ({ defineManifest: (manifest: unknown) => manifest }));

// the required permissions of the store releases (v2026.10.30-1086064830),
// less "tabs" (owner decision 2026-11-27: only a legacy SSO tab listener used
// it; sign-in goes through chrome.identity.launchWebAuthFlow), plus "privacy"
// (owner, 2026-12-17)
const REQUIRED = ["proxy", "storage", "alarms", "identity", "privacy"];

type Permissions = {
	permissions?: string[];
	optional_permissions?: string[];
	host_permissions?: string[];
	optional_host_permissions?: string[];
	content_scripts?: unknown[];
	web_accessible_resources?: unknown[];
};

// a release build's (tests/manifest-for.ts)
async function manifestFor(target: "chrome" | "firefox"): Promise<Permissions> {
	return (await releaseManifestFor(target)) as Permissions;
}

describe("the manifest's permissions", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const target of ["chrome", "firefox"] as const) {
		it(`${target}: the required permissions are the store releases' plus privacy, and the alerts' and Burner's are optional only`, async () => {
			const manifest = await manifestFor(target);

			expect(manifest.permissions).toEqual(REQUIRED);
			expect(manifest.permissions).not.toContain("notifications");
			expect(manifest.optional_permissions).toEqual(["notifications", "nativeMessaging", "scripting"]);
		});

		it(`${target}: Burner's scripts are in no page by the manifest, and no page can load them`, async () => {
			const manifest = await manifestFor(target);

			expect(JSON.stringify(manifest.content_scripts)).not.toContain("burner");
			expect(JSON.stringify(manifest.web_accessible_resources ?? [])).not.toContain("burner");
		});

		it(`${target}: "tabs" is requested neither as required nor as optional`, async () => {
			const manifest = await manifestFor(target);

			expect(manifest.permissions).not.toContain("tabs");
			expect(manifest.optional_permissions ?? []).not.toContain("tabs");
		});
	}

	it("chrome: every site is asked for with Burner alone", async () => {
		const manifest = await manifestFor("chrome");

		expect(manifest.host_permissions).not.toContain("<all_urls>");
		expect(manifest.optional_host_permissions).toEqual(["<all_urls>"]);
	});
});
