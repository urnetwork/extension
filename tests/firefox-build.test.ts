// The Firefox build checks the background entry and keeps each resource's own matches.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const fixtures: string[] = [];
afterEach(() => {
	for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// Run the same patch on a small output directory as the release build runs before packaging.
function build(background: object) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "firefox-build-"));
	fixtures.push(cwd);
	const dir = path.join(cwd, "dist-firefox");
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, "entry.js"), "export {};\n");
	const file = path.join(dir, "manifest.json");
	const resources = [
		{ resources: ["wasm/sdk.wasm"], matches: ["<all_urls>"] },
		{ resources: ["bridge.js"], matches: ["https://ur.io/*"] },
	];
	fs.writeFileSync(file, JSON.stringify({
		background,
		web_accessible_resources: resources.map((entry) => ({ ...entry, use_dynamic_url: false })),
	}));
	const script = fileURLToPath(new URL("../scripts/patch-firefox-build.js", import.meta.url));
	const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
	return { result, manifest: JSON.parse(fs.readFileSync(file, "utf8")), resources };
}

test("the Firefox package keeps the built entry and the matches of each resource", () => {
	const { result, manifest, resources } = build({ scripts: ["entry.js"] });
	expect(result.status, result.stderr).toBe(0);
	expect(manifest.background).toEqual({ scripts: ["entry.js"], type: "module" });
	expect(manifest.web_accessible_resources).toEqual(resources);
});

test("a service worker becomes the Firefox background script", () => {
	const { result, manifest } = build({ service_worker: "entry.js" });
	expect(result.status, result.stderr).toBe(0);
	expect(manifest.background).toEqual({ scripts: ["entry.js"], type: "module" });
});

test("a missing Firefox background script stops the build", () => {
	const { result } = build({ scripts: ["missing.js"] });
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("missing.js");
});
