import { createURNetworkApiClient } from "@urnetwork/sdk/client";

// my-ip-info is asked of the api-v4 host, as it always was, not the client's
// default api host. No retry: the banner polls, and a failed read must show
// as one.
const ipInfoApi = createURNetworkApiClient({
	baseURL: "https://api-v4.bringyour.com",
	retry: false,
});

export interface IpInfo {
	ip: string;
	city: string;
	region: string;
	countryCode: string;
	countryName: string;
	connectedToNetwork: boolean;
}

const IP_INFO_RATE_LIMIT_MS = 500;
let lastFetchAt = 0;
let lastResult: IpInfo | null = null;

/**
 * The address the browser shows, at most one read every IP_INFO_RATE_LIMIT_MS.
 * `changed`: the proxy changed since, so the last answer is another connection's
 * and it is read again.
 */
export async function fetchIpInfo(changed = false): Promise<IpInfo> {
	const now = Date.now();
	const since = now - lastFetchAt;
	if (!changed && 0 <= since && since < IP_INFO_RATE_LIMIT_MS && lastResult !== null) {
		return lastResult;
	}
	lastFetchAt = now;

	// rejects (URNetworkApiError) on a non-2xx or a network failure
	const data = await ipInfoApi.myIpInfo();
	const loc = data.info?.location ?? {};
	lastResult = {
		ip: data.info?.ip ?? "",
		city: loc.city ?? "",
		region: loc.region ?? "",
		countryCode: loc.country?.code?.toUpperCase() ?? "",
		countryName: loc.country?.name ?? "",
		connectedToNetwork: data.connected_to_network === true,
	};
	return lastResult;
}
