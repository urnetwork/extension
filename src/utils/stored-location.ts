// The connect location the popup shows as picked: JSON when the popup stored
// it (popup/components/ConnectScreen.tsx), an object when a ur.io page's pick
// was stored for it (bridge/background.ts persistLocation).
import type { ConnectLocation } from "./sdk-types";

export const STORAGE_KEY_SELECTED_LOCATION = "selected_connect_location";

/** The stored pick, undefined for best available. */
export async function storedConnectLocation(): Promise<ConnectLocation | undefined> {
	const result = await chrome.storage.local.get(STORAGE_KEY_SELECTED_LOCATION);
	const value: unknown = result[STORAGE_KEY_SELECTED_LOCATION];
	if (typeof value === "string") {
		try {
			return JSON.parse(value) as ConnectLocation;
		} catch {
			return undefined;
		}
	}
	return value && typeof value === "object" ? (value as ConnectLocation) : undefined;
}
