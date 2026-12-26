// A connect location as a comparable key. The install's one hosted proxy
// client is reused only at the location its hosted device runs at
// (bridge/background.ts); any other pick moves the device or replaces the
// client.
import type { ConnectLocation } from "./sdk-types";

export const BEST_AVAILABLE_LOCATION_KEY = "best_available";

export function connectLocationKey(location: ConnectLocation | null | undefined): string {
	const id = location?.connect_location_id as Record<string, unknown> | null | undefined;
	if (!id || id.best_available) return BEST_AVAILABLE_LOCATION_KEY;
	const entries = Object.entries(id)
		.filter(([, value]) => value !== undefined && value !== null && value !== false && value !== "")
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (entries.length === 0) return BEST_AVAILABLE_LOCATION_KEY;
	return JSON.stringify(Object.fromEntries(entries));
}

/** The key of a place's location id (null for best available). */
export function locationIdKey(locationId: string | null | undefined): string {
	return locationId
		? connectLocationKey({ connect_location_id: { location_id: locationId } } as ConnectLocation)
		: BEST_AVAILABLE_LOCATION_KEY;
}

// The id a ur.io page is handed for a location, and hands back: a place's bare
// location id, null for best available, and for a device or a collection the
// sdk's composite id ('{"client_id":"…"}'), the only form that names one. The
// page's sdk takes both where a location goes (sdk/js/device_remote.go
// parseConnectLocationId, since 2026-09-02).
export function handedLocationId(location: ConnectLocation | null | undefined): string | null {
	const key = connectLocationKey(location);
	return key === BEST_AVAILABLE_LOCATION_KEY ? null : (connectLocationPageId(location) ?? key);
}

/**
 * The location an id of handedLocationId names, undefined for best available.
 * Throws on a composite id that names none, or more than one.
 */
export function handedLocation(id: string | null | undefined): ConnectLocation | undefined {
	if (!id) return undefined;
	if (!id.startsWith("{")) {
		return { connect_location_id: { location_id: id } } as ConnectLocation;
	}
	let named: Array<[string, unknown]> = [];
	try {
		named = Object.entries(JSON.parse(id) as Record<string, unknown>);
	} catch {
		// refused below
	}
	const [kind, value] = named[0] ?? [];
	if (
		named.length !== 1 ||
		(kind !== "client_id" && kind !== "location_group_id" && kind !== "location_id") ||
		typeof value !== "string" ||
		value === ""
	) {
		throw new Error("Unknown location");
	}
	const connectLocationId: ConnectLocation["connect_location_id"] = { [kind]: value };
	return { connect_location_id: connectLocationId } as ConnectLocation;
}

/** The page location id of a connect location, null when it has none. */
export function connectLocationPageId(location: ConnectLocation | null | undefined): string | null {
	const locationId = location?.connect_location_id?.location_id;
	return typeof locationId === "string" && locationId !== "" ? locationId : null;
}
