// The generated URnetwork api client (@urnetwork/sdk/client: every operation
// of the OpenAPI spec, wasm-free and DOM-free) for the code that runs outside
// the popup's React tree — the MV3 service worker (background/, bridge/).
// The popup uses the same client through useAPI().client.
import { createURNetworkApiClient, type URNetworkApiClient } from "@urnetwork/sdk/client";
import { extensionClientInfoHeaders } from "./client-info";
import { networkToken } from "./network-credential";

export const API_TIMEOUT_MS = 15_000;

let client: URNetworkApiClient | null = null;

/**
 * The shared client. Bearer operations authenticate with the network token
 * (utils/network-credential.ts), read per request so a refreshed or cleared one is picked up;
 * callers holding a specific JWT pass it per call as `{ token }`. Every request
 * carries the extension's client info (utils/client-info.ts).
 */
export function extensionApiClient(): URNetworkApiClient {
	if (!client) {
		client = createURNetworkApiClient({
			token: networkToken,
			headers: extensionClientInfoHeaders(),
			timeoutMs: API_TIMEOUT_MS,
		});
	}
	return client;
}
