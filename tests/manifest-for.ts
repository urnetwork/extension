// The manifest a build gets, resolved as crxjs resolves manifest.config.ts:
// its default export is a function of vite's command ("build" for every
// release, "serve" for the dev server), for Chrome or Firefox
// (BROWSER_TARGET). A test file using it mocks @crxjs/vite-plugin's
// defineManifest to return what it is given:
//   vi.mock("@crxjs/vite-plugin", () => ({ defineManifest: (manifest: unknown) => manifest }));
import { vi } from "vitest";

export async function manifestFor(
	target: "chrome" | "firefox",
	command: "build" | "serve" = "build",
): Promise<Record<string, unknown>> {
	vi.resetModules();
	vi.stubEnv("BROWSER_TARGET", target === "firefox" ? "firefox" : "");
	const exported = (await import("../manifest.config")).default as unknown;
	const env = { command, mode: command === "build" ? "production" : "development" };
	return (typeof exported === "function" ? await exported(env) : exported) as Record<string, unknown>;
}
