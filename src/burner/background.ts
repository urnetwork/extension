// Burner in web pages, the background's part: it connects this browser to Burner,
// keeps Burner's scripts in pages while it is connected, and passes each page's
// request to the app on this computer.
//
// The page's address is the browser's word on the port's sender and never the
// page's or the script's. Only https counts, and a frame only where it is of the
// same site as the tab. What the app answers goes back to the port that asked, so to
// that document alone. Nothing of it is stored or logged.

import { burnerAccessGranted, concernsBurner } from "./access";
import { askHost, askHostUnlocking } from "./host";
import { BURNER_PORT, type BurnerAnswer, type BurnerAsk, type BurnerPortAnswer, type BurnerPortMessage } from "./messages";
import { dropBurnerScripts, keepBurnerScripts } from "./scripts";
import { awayText, browserId, burnerConnecting, burnerPaired, burnerState, forgetBurner } from "./session";

const FOLLOW_MILLIS = 2_000;

let following = false;

/**
 * Goes on with a connecting that the person began, until the app has an answer, whether
 * or not the popup is still open.
 */
async function follow(): Promise<void> {
	if (following || typeof chrome.runtime.connectNative !== "function") return;
	following = true;
	try {
		while ((await burnerConnecting()) !== null && (await burnerState()).state === "waiting") {
			await new Promise((resolve) => setTimeout(resolve, FOLLOW_MILLIS));
		}
	} finally {
		following = false;
	}
}

/**
 * The https origin that a port's document has, "" where Burner fills nothing: no web
 * page, plain http, or a frame of another site than its tab. The script itself also
 * holds every frame between the two to that (content/burner-fill.ts).
 */
export function pageOrigin(sender: chrome.runtime.MessageSender | undefined): string {
	if (!sender || (chrome.runtime.id && sender.id !== chrome.runtime.id) || !sender.tab) return "";
	const originOf = (value: string | undefined): string => {
		try {
			const url = new URL(value ?? "");
			return url.protocol === "https:" ? url.origin : "";
		} catch {
			return "";
		}
	};
	const origin = originOf(sender.origin);
	if (origin === "" || origin !== sender.origin) return "";
	return sender.frameId === 0 || originOf(sender.tab.url) === origin ? origin : "";
}

const MAX_CREDENTIALS = 64;
const MAX_TEXT = 8 * 1024;

function text(value: unknown): string {
	return typeof value === "string" && value.length <= MAX_TEXT ? value : "";
}

function texts(value: unknown): string[] {
	return Array.isArray(value) ? value.slice(0, MAX_CREDENTIALS).map(text).filter((item) => item !== "") : [];
}

/** The app's method for what a page asks, null for what is none of ours. */
export function burnerRequest(ask: BurnerAsk): { method: string; params: Record<string, unknown>; unlocks: boolean } | null {
	switch (ask?.ask) {
		case "logins":
			return { method: "mail.browser.logins", params: ask.field === "code" ? { field: "code" } : {}, unlocks: false };
		case "passkeys":
			return { method: "mail.browser.logins", params: { rp_id: text(ask.rpId), credential_ids: texts(ask.credentialIds) }, unlocks: false };
		case "fill":
			return {
				method: "mail.browser.fill",
				params: { entry_id: text(ask.entryId), field: ask.field === "code" ? "code" : "password" },
				unlocks: true,
			};
		case "address":
			return { method: "mail.browser.address", params: {}, unlocks: true };
		case "passkey.get":
			return {
				method: "mail.browser.passkey.get",
				params: {
					entry_id: text(ask.entryId),
					rp_id: text(ask.rpId),
					challenge: text(ask.challenge),
					credential_ids: texts(ask.credentialIds),
				},
				unlocks: true,
			};
		case "passkey.create":
			return {
				method: "mail.browser.passkey.create",
				params: {
					rp_id: text(ask.rpId),
					challenge: text(ask.challenge),
					credential_ids: texts(ask.credentialIds),
					user_handle: text(ask.userHandle),
					user_name: text(ask.userName),
					algorithms: Array.isArray(ask.algorithms)
						? ask.algorithms.filter((algorithm) => Number.isSafeInteger(algorithm)).slice(0, MAX_CREDENTIALS)
						: [],
				},
				unlocks: true,
			};
	}
	return null;
}

async function answerPage(origin: string, ask: BurnerAsk, signal: AbortSignal): Promise<BurnerAnswer> {
	const request = burnerRequest(ask);
	if (!request || origin === "") return { refused: "page", text: "browser_fill_page" };
	const params = { ...request.params, browser_id: await browserId(), origin };
	try {
		const answer = (await (request.unlocks
			? askHostUnlocking(request.method, params, signal)
			: askHost(request.method, params))) as BurnerAnswer;
		if (answer.refused === "unpaired") await forgetBurner();
		return answer;
	} catch (err) {
		if (signal.aborted) return { refused: "ended" };
		return { refused: "not_ready", text: awayText(err) };
	}
}

function serve(port: chrome.runtime.Port): void {
	const origin = pageOrigin(port.sender);
	const waiting = new Map<number, AbortController>();
	port.onDisconnect.addListener(() => {
		void chrome.runtime.lastError;
		for (const controller of waiting.values()) controller.abort();
		waiting.clear();
	});
	port.onMessage.addListener((message: BurnerPortMessage) => {
		if (!message || typeof message !== "object" || "ping" in message) return;
		if ("cancel" in message) {
			waiting.get(message.cancel)?.abort();
			return;
		}
		const { id, ask } = message;
		if (typeof id !== "number" || waiting.has(id)) return;
		const controller = new AbortController();
		waiting.set(id, controller);
		void answerPage(origin, ask, controller.signal).then((answer) => {
			if (!waiting.delete(id)) return;
			try {
				port.postMessage({ id, answer } satisfies BurnerPortAnswer);
			} catch {
				// the page is gone
			}
		});
	});
}

/** Each start: an update of the extension ends its registered scripts, and they come back. */
async function restore(): Promise<void> {
	if (!(await burnerAccessGranted())) return;
	if (await burnerPaired()) await keepBurnerScripts();
	await follow();
}

function restoreOrSay(): void {
	restore().catch((err) => {
		console.error("Burner could not go on in this browser:", err);
	});
}

export function initBurner(): void {
	chrome.runtime.onInstalled.addListener(restoreOrSay);
	chrome.runtime.onStartup.addListener(restoreOrSay);

	chrome.runtime.onConnect.addListener((port) => {
		if (port.name === BURNER_PORT) serve(port);
	});

	// Connect Burner asked the browser, and its question can have closed the popup: this
	// goes on, and the popup shows the number that the person compares
	chrome.permissions?.onAdded?.addListener((permissions) => {
		if (!concernsBurner(permissions)) return;
		void (async () => {
			if (!(await burnerAccessGranted())) return;
			restoreOrSay();
			if ((await burnerConnecting()) === null) return;
			// refused where it is open already, or where the browser lets only a press open it
			await chrome.action?.openPopup?.().catch(() => {});
		})();
	});
	chrome.permissions?.onRemoved?.addListener((permissions) => {
		// the person took it back in the browser: the scripts go with it. The app keeps the
		// browser until the person takes that back too, so giving it again needs no new pairing
		if (concernsBurner(permissions)) void dropBurnerScripts().catch(() => {});
	});

	restoreOrSay();
}
