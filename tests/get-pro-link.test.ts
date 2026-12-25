// ur.io's Get Pro, marked with where the extension opened it from (owner,
// 2026-12-21: "Mark the link, ur.io logs it"): /app/offer reads `entry` for
// its paywall.shown entry point, else email_link. The marker is a value of the
// sdk's closed entry-point set, the apps' value for the same surface, and
// GET_PRO_URL itself stays unmarked.
import { describe, expect, it } from "vitest";
import { PAYWALL_ENTRY_POINTS } from "@urnetwork/sdk";
import {
	GET_PRO_CLIENT_LIMIT_URL,
	GET_PRO_ENTRY_PARAM,
	GET_PRO_OUT_OF_DATA_URL,
	GET_PRO_RENEW_URL,
	getProUrlFrom,
} from "../src/utils/get-pro-link";
import { GET_PRO_URL } from "../src/utils/out-of-balance";
import { PRO_STEP_URL } from "../src/utils/pro-step";

describe("Get Pro's entry-point marker", () => {
	it("the out-of-data alert and the low-data banner: out_of_data", () => {
		expect(GET_PRO_OUT_OF_DATA_URL).toBe("https://ur.io/app/offer?entry=out_of_data");
	});

	it("Pro ending's Renew of a year bought again: get_pro", () => {
		expect(GET_PRO_RENEW_URL).toBe("https://ur.io/app/offer?entry=get_pro");
	});

	it("the device-limit notice: feature_gate, as the apps' client limit notice", () => {
		expect(GET_PRO_CLIENT_LIMIT_URL).toBe("https://ur.io/app/offer?entry=feature_gate");
	});

	it("the Pro step: feature_gate, a feature that is part of Pro, and that the extension waits for it", () => {
		// written out where the background can use it without the whole sdk
		expect(PRO_STEP_URL).toBe(`${getProUrlFrom("feature_gate")}&from=extension`);
		// no account and no sign-in code: web servers log addresses
		expect([...new URL(PRO_STEP_URL).searchParams.keys()]).toEqual([GET_PRO_ENTRY_PARAM, "from"]);
		expect(new URL(PRO_STEP_URL).hash).toBe("");
	});

	it("only a value of the sdk's entry points, and only the marker", () => {
		for (const url of [
			GET_PRO_OUT_OF_DATA_URL,
			GET_PRO_RENEW_URL,
			GET_PRO_CLIENT_LIMIT_URL,
		]) {
			const parsed = new URL(url);
			expect(`${parsed.origin}${parsed.pathname}`).toBe(GET_PRO_URL);
			expect([...parsed.searchParams.keys()]).toEqual([GET_PRO_ENTRY_PARAM]);
			expect(PAYWALL_ENTRY_POINTS).toContain(parsed.searchParams.get(GET_PRO_ENTRY_PARAM));
		}
	});

	it("a value outside the set marks nothing", () => {
		for (const value of ["", "extension", "OUT_OF_DATA", "out_of_data&x=1", "a1b2c3"]) {
			expect(getProUrlFrom(value), value).toBe(GET_PRO_URL);
		}
	});

	it("GET_PRO_URL stays unmarked for any other caller", () => {
		expect(GET_PRO_URL).toBe("https://ur.io/app/offer");
	});
});
