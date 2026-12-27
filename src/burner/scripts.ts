// Burner's two scripts in web pages, which run only while this browser is connected
// to Burner. Registered with the browser and not named in the manifest, so nobody
// else's pages get them. Built beside the geolocation scripts (vite.config.ts).

/** The marks in login fields and the panel. */
export const FILL_SCRIPT = "burner-fill.js";
/** The page's own passkey calls. */
export const PASSKEYS_SCRIPT = "burner-passkeys.js";

const FILL_ID = "burner-fill";
const PASSKEYS_ID = "burner-passkeys";

// https alone: Burner fills nothing else
const MATCHES = ["https://*/*"];

function scripts(): chrome.scripting.RegisteredContentScript[] {
	const shared = { matches: MATCHES, allFrames: true, runAt: "document_start" as const, persistAcrossSessions: true };
	return [
		// the isolated one first: it hears the other's first word
		{ ...shared, id: FILL_ID, js: [FILL_SCRIPT] },
		{ ...shared, id: PASSKEYS_ID, js: [PASSKEYS_SCRIPT], world: "MAIN" },
	];
}

/** Has both run in every page that opens from now on. */
export async function keepBurnerScripts(): Promise<void> {
	if (!chrome.scripting?.registerContentScripts) return;
	const ids = [FILL_ID, PASSKEYS_ID];
	const there = await chrome.scripting.getRegisteredContentScripts({ ids });
	const there_ids = new Set(there.map((script) => script.id));
	const missing = scripts().filter((script) => !there_ids.has(script.id));
	if (missing.length !== 0) await chrome.scripting.registerContentScripts(missing);
}

/** Ends them for every page that opens from now on. */
export async function dropBurnerScripts(): Promise<void> {
	if (!chrome.scripting?.getRegisteredContentScripts) return;
	const there = await chrome.scripting.getRegisteredContentScripts({ ids: [FILL_ID, PASSKEYS_ID] });
	if (there.length !== 0) await chrome.scripting.unregisterContentScripts({ ids: there.map((script) => script.id) });
}
