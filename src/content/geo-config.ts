// Geolocation override — ISOLATED world companion.
//
// The MAIN-world patch (geo-main.ts) has no `chrome.*`, so it cannot read the
// user's opt-in or the provider coordinates itself. This script runs in the
// same frames at document_start with extension privileges, reads
// chrome.storage.local, and hands the result to the patch over a private
// channel: a detached element the page never sees (geo-protocol.ts). Nothing
// it dispatches where the page can listen carries a location.
//
// Why storage and not messaging: chrome.storage.local is readable from a
// content script on both Chromium and Firefox without the background service
// being awake, and chrome.storage.onChanged delivers live updates to every
// frame for free — so the override keeps working with the popup closed and
// after an MV3 service-worker restart. (chrome.storage.session would need
// setAccessLevel("TRUSTED_AND_UNTRUSTED_CONTEXTS"), which is not available on
// every Firefox we support.)
//
// It stays *silent* on pages where the feature has never been on: it sends the
// patch no config there, and the patch times out and restores the native
// methods. The channel handshake itself runs on every page, but only at
// document_start, before any page script can listen, and carries no data.
import {
	GEO_CHANNEL_ACK_EVENT,
	GEO_CHANNEL_EVENT,
	GEO_CONFIG_EVENT,
	GEO_REQUEST_EVENT,
	STORAGE_KEY_GEO_ENABLED,
	STORAGE_KEY_GEO_POSITION,
	geoPositionCounts,
	type GeoConfigFrame,
	type GeoOverrideConfig,
	type GeoSyncPosition,
} from "./geo-protocol";

// The private channel: created here, never inserted into the document, so only
// the two scripts hold it (geo-protocol.ts).
let channel: Element | null = null;
// the patch took the channel: requests are no longer answered
let acked = false;
// the patch's request was answered once already
let answeredRequest = false;
let last: GeoOverrideConfig | null = null;

function offer(): void {
	if (channel === null || acked) return;
	try {
		// carries the element, not data; dispatched on document only while both
		// scripts start, before any page script runs
		document.dispatchEvent(new MouseEvent(GEO_CHANNEL_EVENT, { relatedTarget: channel }));
	} catch {
		// document gone
	}
}

function onRequest(): void {
	// the patch asks once, at its start; a later request is a page's
	if (acked || answeredRequest) return;
	answeredRequest = true;
	document.removeEventListener(GEO_REQUEST_EVENT, onRequest);
	offer();
}

function onAck(): void {
	if (acked) return;
	acked = true;
	document.removeEventListener(GEO_REQUEST_EVENT, onRequest);
	if (last !== null) deliver(last);
}

function deliver(config: GeoOverrideConfig): void {
	if (channel === null || !acked) return;
	const frame: GeoConfigFrame = { config };
	try {
		// on the detached element alone, never on document or window; a string
		// detail: object details do not cross the world boundary on Firefox
		// without cloneInto()
		channel.dispatchEvent(new CustomEvent(GEO_CONFIG_EVENT, { detail: JSON.stringify(frame) }));
	} catch {
		// document gone
	}
}

function send(config: GeoOverrideConfig): void {
	last = config;
	deliver(config);
}

function openChannel(): void {
	try {
		channel = document.createElement("span");
		channel.addEventListener(GEO_CHANNEL_ACK_EVENT, onAck);
		document.addEventListener(GEO_REQUEST_EVENT, onRequest);
	} catch {
		// no document: the patch times out and stays native
		channel = null;
		return;
	}
	// for a patch that is already listening
	offer();
}

function toConfig(enabled: boolean, raw: unknown): GeoOverrideConfig {
	if (!enabled || !raw || typeof raw !== "object") return { active: false };
	const position = raw as Partial<GeoSyncPosition>;
	const lat = Number(position.lat);
	const lon = Number(position.lon);
	const accuracy = Number(position.accuracy);
	if (!Number.isFinite(lat) || lat < -90 || lat > 90) return { active: false };
	if (!Number.isFinite(lon) || lon < -180 || lon > 180) return { active: false };
	if (!Number.isFinite(accuracy) || accuracy <= 0) return { active: false };
	// a position nobody has refreshed in hours is not where traffic exits any more
	if (!geoPositionCounts(position.updatedAt, Date.now())) return { active: false };
	return { active: true, lat, lon, accuracy };
}

function read(): void {
	let result: Promise<Record<string, unknown>>;
	try {
		// Promise.resolve so a browser that only honours the callback form does
		// not throw here — the read simply yields nothing and geo-main.ts falls
		// back to the native methods.
		result = Promise.resolve(
			chrome.storage.local.get([STORAGE_KEY_GEO_ENABLED, STORAGE_KEY_GEO_POSITION]),
		);
	} catch {
		// extension context invalidated (update/uninstall)
		return;
	}
	result
		.then((raw) => {
			const stored = raw ?? {};
			const enabled = stored[STORAGE_KEY_GEO_ENABLED] === true;
			// stay quiet on pages that never had the feature on — see the note above
			if (!enabled && last === null) return;
			send(toConfig(enabled, stored[STORAGE_KEY_GEO_POSITION]));
		})
		.catch(() => {
			// storage unavailable — geo-main.ts falls back to the native methods
		});
}

openChannel();

try {
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area !== "local") return;
		if (!changes[STORAGE_KEY_GEO_ENABLED] && !changes[STORAGE_KEY_GEO_POSITION]) return;
		read();
	});
} catch {
	// no storage listener — the config is still read once below
}

read();
