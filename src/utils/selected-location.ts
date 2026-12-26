// The connect location the popup shows and connects at, as it is stored
// (popup/components/ConnectScreen.tsx). The popup stores its picks as JSON
// text; a location the background follows (an app moved the device to it, or a
// pick it handed to an open ur.io tab) is stored as an object
// (bridge/background.ts persistLocation). Both forms are read, so what an
// earlier version stored counts too.
import type { ConnectLocation } from "./sdk-types";

export const STORAGE_KEY_SELECTED_LOCATION = "selected_connect_location";

/** The stored location, undefined for best available. */
export async function storedSelectedLocation(): Promise<ConnectLocation | undefined> {
	const result = await chrome.storage.local.get(STORAGE_KEY_SELECTED_LOCATION);
	let value: unknown = result[STORAGE_KEY_SELECTED_LOCATION];
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	return value && typeof value === "object" ? (value as ConnectLocation) : undefined;
}
