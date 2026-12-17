// Whether a runtime message comes from one of this extension's own pages (the
// popup), as every message the background answers on chrome.runtime.onMessage
// should (background/index.ts: sign-in, connect, disconnect, location, alerts).
//
// chrome.runtime.onMessage also hears the extension's content scripts, and
// those run inside web pages' renderers: the geolocation companion on every
// page, the bridge on ur.io. None of them sends the background a message (the
// bridge talks over its own ports, the companion only reads storage), so a
// message from one is never the popup's and is not answered. An extension page
// reports a url under the extension's own base url; a content script reports
// the page's.
export type RuntimeSender = {
	id?: string;
	url?: string;
};

export function isExtensionPageSender(sender: RuntimeSender | undefined | null): boolean {
	if (!sender) return false;
	const ownId = chrome.runtime?.id;
	if (ownId && sender.id !== ownId) return false;
	let base: string;
	try {
		base = chrome.runtime.getURL("");
	} catch {
		return false;
	}
	return typeof sender.url === "string" && base !== "" && sender.url.startsWith(base);
}
