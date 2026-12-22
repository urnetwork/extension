// ur.io's Get Pro (GET_PRO_URL), marked with where the extension opened it
// from (owner, 2026-12-21: "Mark the link, ur.io logs it"). The extension
// sends no client events; ur.io's /app/offer sends the paywall impression
// (paywall.shown) for the sheet it shows, and takes its entry point from the
// `entry` marker, else email_link. So the marker's value is one of the sdk's
// closed entry points (the apps' values), never an identifier:
// - the out-of-data alert's link and the low-data banner's Get Pro:
//   out_of_data (the apps' out-of-data notice and low-data banner, parity P1);
// - Pro ending's Renew that buys a new year: get_pro (the apps' Renew);
// - the device-limit notice's Get Pro: feature_gate (the apps' client limit
//   notice opens the upgrade at feature_gate, for the client_limit feature);
// - the Pro screen's and the grace notice's button (hosted proxies are part of
//   Pro, utils/hosted-proxies.ts): feature_gate too.
// GET_PRO_URL itself stays unmarked.
import {
	PAYWALL_ENTRY_POINTS,
	PAYWALL_ENTRY_POINT_FEATURE_GATE,
	PAYWALL_ENTRY_POINT_GET_PRO,
	PAYWALL_ENTRY_POINT_OUT_OF_DATA,
} from "@urnetwork/sdk";
import { GET_PRO_URL } from "./out-of-balance";

// the query parameter ur.io's /app/offer reads its paywall entry point from
export const GET_PRO_ENTRY_PARAM = "entry";

/** ur.io's Get Pro marked with `entryPoint`; unmarked for a value outside the sdk's entry points. */
export function getProUrlFrom(entryPoint: string): string {
	if (!PAYWALL_ENTRY_POINTS.includes(entryPoint)) return GET_PRO_URL;
	const url = new URL(GET_PRO_URL);
	url.searchParams.set(GET_PRO_ENTRY_PARAM, entryPoint);
	return url.toString();
}

/** The out-of-data alert's and the low-data banner's Get Pro. */
export const GET_PRO_OUT_OF_DATA_URL = getProUrlFrom(PAYWALL_ENTRY_POINT_OUT_OF_DATA);

/** Pro ending's Renew of a year that is bought again. */
export const GET_PRO_RENEW_URL = getProUrlFrom(PAYWALL_ENTRY_POINT_GET_PRO);

/** The device-limit notice's Get Pro. */
export const GET_PRO_CLIENT_LIMIT_URL = getProUrlFrom(PAYWALL_ENTRY_POINT_FEATURE_GATE);

/** The Pro screen's and the grace notice's Get Pro: hosted proxies are part of Pro. */
export const GET_PRO_HOSTED_PROXIES_URL = getProUrlFrom(PAYWALL_ENTRY_POINT_FEATURE_GATE);
