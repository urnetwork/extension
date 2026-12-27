// How this browser stands with Burner: connecting it, and what the app says of it.
// The popup and the background both run this, each in its own context. Chromium gives
// connectNative to the contexts that open after the person allowed it, and not to a
// background that runs already, so the popup goes on alone until that one restarts.

import { burnerAccessGranted } from "./access";
import { askHost, BurnerHostAbsent, BurnerHostStale } from "./host";
import type { BurnerView } from "./messages";
import { dropBurnerScripts, keepBurnerScripts } from "./scripts";

/** chrome.storage.local: which browser asks. It opens nothing by itself. */
export const STORAGE_KEY_BROWSER_ID = "burner_browser_id";
/** chrome.storage.local: the app let this browser in, so pages get the scripts. */
export const STORAGE_KEY_PAIRED = "burner_paired";
/** chrome.storage.local: a connecting that isn't done (Connecting). */
export const STORAGE_KEY_CONNECTING = "burner_connecting";

/** asked: the person pressed Connect Burner. waiting: the app asks the person. */
type Connecting = { step: "asked" | "waiting"; at: number };

// longer than the app waits for its answer
const CONNECTING_MILLIS = 10 * 60_000;
const LOCK = "urnetwork-burner";

type HostState = {
	state?: BurnerView["state"];
	browser_id?: string;
	code?: string;
	network?: string;
	text?: string;
	action?: BurnerView["action"];
};

export async function browserId(): Promise<string> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_BROWSER_ID);
	const id: unknown = stored[STORAGE_KEY_BROWSER_ID];
	return typeof id === "string" ? id : "";
}

export async function burnerPaired(): Promise<boolean> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_PAIRED);
	return stored[STORAGE_KEY_PAIRED] === true;
}

/** The connecting that isn't done, null for none. */
export async function burnerConnecting(): Promise<Connecting["step"] | null> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_CONNECTING);
	const connecting = stored[STORAGE_KEY_CONNECTING] as Connecting | undefined;
	if (!connecting || CONNECTING_MILLIS < Math.abs(Date.now() - connecting.at)) return null;
	return connecting.step === "asked" || connecting.step === "waiting" ? connecting.step : null;
}

export async function setBurnerConnecting(step: Connecting["step"] | null): Promise<void> {
	if (step === null) {
		await chrome.storage.local.remove(STORAGE_KEY_CONNECTING);
		return;
	}
	await chrome.storage.local.set({ [STORAGE_KEY_CONNECTING]: { step, at: Date.now() } satisfies Connecting });
}

/** Ends what this browser has of Burner. */
export async function forgetBurner(): Promise<void> {
	await chrome.storage.local.remove([STORAGE_KEY_BROWSER_ID, STORAGE_KEY_PAIRED]);
	await dropBurnerScripts();
}

/** The id of the text that says why the app gave no answer. */
export function awayText(err: unknown): string {
	if (err instanceof BurnerHostStale) return "browser_fill_restart";
	return err instanceof BurnerHostAbsent ? "browser_fill_no_app" : "browser_fill_failed";
}

function away(err: unknown): BurnerView {
	return { state: "not_ready", text: awayText(err), action: "" };
}

const UNASKED: BurnerView = { state: "unpaired", text: "browser_fill_connect", action: "pair" };

/** Takes what the app says of this browser: its scripts stand only while it is let in. */
async function take(state: HostState): Promise<BurnerView> {
	if (state.browser_id) await chrome.storage.local.set({ [STORAGE_KEY_BROWSER_ID]: state.browser_id });
	if (state.state === "paired") {
		await chrome.storage.local.set({ [STORAGE_KEY_PAIRED]: true });
		await setBurnerConnecting(null);
		await keepBurnerScripts();
	} else if (state.state === "waiting") {
		await setBurnerConnecting("waiting");
	} else if (state.state === "unpaired" && state.action === "pair") {
		// the app doesn't know it any more, or the person refused it there. While nobody is
		// signed in there it offers no pairing, and the browser stays as it is
		if ((await burnerConnecting()) === "waiting") await setBurnerConnecting(null);
		await forgetBurner();
	}
	return {
		state: state.state ?? "not_ready",
		code: state.code,
		network: state.network,
		text: state.text ?? "browser_fill_failed",
		action: state.action ?? "",
	};
}

async function read(): Promise<BurnerView> {
	if (!(await burnerAccessGranted())) return UNASKED;
	try {
		return await take((await askHost("mail.browser.state", { browser_id: await browserId() })) as HostState);
	} catch (err) {
		return away(err);
	}
}

async function pair(): Promise<BurnerView> {
	const now = await read();
	if (now.action !== "pair") return now;
	// before the asking, so that a second reader doesn't ask again
	await setBurnerConnecting(null);
	try {
		return await take((await askHost("mail.browser.pair", { browser_id: await browserId() })) as HostState);
	} catch (err) {
		return away(err);
	}
}

/** One at a time in the whole extension: two would leave the app two questions. */
function alone(work: () => Promise<BurnerView>): Promise<BurnerView> {
	return navigator.locks.request(LOCK, work) as Promise<BurnerView>;
}

/** How this browser stands, after going on with a connecting that the person began. */
export function burnerState(): Promise<BurnerView> {
	return alone(async () => {
		const granted = await burnerAccessGranted();
		return granted && (await burnerConnecting()) === "asked" ? pair() : read();
	});
}

/** Asks the app to let this browser in. */
export function burnerPair(): Promise<BurnerView> {
	return alone(pair);
}

export async function burnerUnpair(): Promise<BurnerView> {
	try {
		await askHost("mail.browser.unpair", { browser_id: await browserId() });
	} catch {
		// the person can take it back in the app too
	}
	await setBurnerConnecting(null);
	await forgetBurner();
	return burnerState();
}

export async function burnerOpenApp(): Promise<void> {
	try {
		await askHost("host.open_app", undefined);
	} catch {
		// the next reading says how it stands
	}
}
