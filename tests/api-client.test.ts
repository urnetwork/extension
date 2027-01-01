// The hand-written api calls now go through the sdk's generated client
// (@urnetwork/sdk/client). These pin the wire behavior the old fetch code had
// — same endpoints, same bearer token, same error results the bridge and the
// popup read — against a stubbed fetch (tests/setup.ts disables the network).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock } from "./chrome-mock";
import {
	authNetworkClient,
	issueWelcomeOffer,
	networkProxyList,
	proOffer,
	proxyClientLimit,
	removeNetworkClient,
	subscriptionBalance,
	subscriptionWindows,
} from "../src/bridge/api";
import { buildAuthParams } from "../src/utils/auth-params";

const packageVersion: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

type Call = { url: string; method: string; headers: Headers; body: unknown };

function stubFetch(respond: (call: Call) => Response | Promise<Response>): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
		};
		calls.push(call);
		return respond(call);
	});
	return calls;
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
	installChromeMock();
});

afterEach(() => {
	vi.useRealTimers();
});

it("uses the same account snapshot for the subscription balance and store windows", async () => {
	const account = "subscription-fixture";
	const calls = stubFetch(() =>
		json(200, {
			balance_byte_count: 42,
			subscriptions: [{ store: "example", cadence: "MONTHLY", end_time: "2027-02-01T00:00:00Z" }],
		}),
	);

	expect(await subscriptionBalance(account)).toMatchObject({ balanceByteCount: 42 });
	expect((await subscriptionWindows(account))?.[0]).toMatchObject({ store: "example", cadence: "monthly" });
	expect(calls).toHaveLength(2);
	for (const call of calls) {
		expect(call.headers.get("Authorization")).toBe("Bearer " + account);
		expect(new URL(call.url).search).toBe("");
	}
});

describe("bridge authNetworkClient", () => {
	it("POSTs the auth params to /network/auth-client with the given jwt", async () => {
		const calls = stubFetch(() =>
			json(200, {
				by_client_jwt: "client.jwt",
				proxy_config_result: { auth_token: "t", instance_id: "i", proxy_host: "h", https_proxy_port: 443 },
			}),
		);
		const args = buildAuthParams();
		const result = await authNetworkClient(args, "network.jwt");

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.bringyour.com/network/auth-client");
		expect(calls[0].method).toBe("POST");
		expect(calls[0].headers.get("Authorization")).toBe("Bearer network.jwt");
		expect(calls[0].body).toEqual(JSON.parse(JSON.stringify(args)));
		expect(calls[0].body).toMatchObject({
			proxy_config: { https_require_auth: false, enable_wg: false },
		});
		expect(result.by_client_jwt).toBe("client.jwt");
		expect(result.proxy_config_result?.instance_id).toBe("i");
		expect(result.error).toBeFalsy();
	});

	// The server records the account's onboarding platform from the client info
	// of the client that authenticates: the extension is the web platform's
	// app, and its distribution names which build it is.
	it("sends the extension's client info: web, its version and its build", async () => {
		const calls = stubFetch(() => json(200, { by_client_jwt: "client.jwt" }));
		await authNetworkClient(buildAuthParams(), "network.jwt");
		await removeNetworkClient("client-1", "network.jwt");
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(JSON.parse(call.headers.get("X-UR-ClientInfo") ?? "null")).toEqual({
				v: 1,
				device_type: "web",
				app_version: packageVersion,
				distribution: "extension_chrome",
			});
		}
	});

	it("resolves a handled failure (200 with error) as the result's error", async () => {
		stubFetch(() => json(200, { error: { message: "limit", client_limit_exceeded: true } }));
		const result = await authNetworkClient(buildAuthParams(), "jwt");
		expect(result.proxy_config_result).toBeNull();
		expect(result.error).toEqual({ message: "limit", client_limit_exceeded: true });
	});

	// A refused proxy is a 402 with the server's reason (x402 answers
	// {error: "..."}); the page shows it. It used to become "HTTP error! status: 402".
	it("keeps the server's reason for a 402 plan limit, the status error otherwise", async () => {
		const reason =
			"Your plan's limit of 5 active proxies is reached. Remove a proxy to create another, or upgrade to UR Pro for more.";
		stubFetch(() => json(402, { x402Version: 1, error: reason, accepts: [] }));
		expect(await authNetworkClient(buildAuthParams(), "jwt")).toEqual({
			proxy_config_result: null,
			error: { message: reason, client_limit_exceeded: true, upgrade_required: true },
		});

		stubFetch(() => json(402, { error: { message: "payment required" } }));
		expect((await authNetworkClient(buildAuthParams(), "jwt")).error?.message).toBe("payment required");

		stubFetch(() => json(500, {}));
		const result = await authNetworkClient(buildAuthParams(), "jwt");
		expect(result.error?.message).toBe("HTTP error! status: 500");
		expect(result.error?.upgrade_required).toBe(false);
		expect(result.error?.client_limit_exceeded).toBe(false);
	});

	// a hosted proxy that needs Pro: its reason decides (utils/hosted-proxies.ts),
	// so it reaches the bridge whatever the status it came with
	it("keeps the refusal's reason: a 200, or a body with another status", async () => {
		const error = {
			message: "Hosted proxies are part of Pro.",
			client_limit_exceeded: false,
			upgrade_required: true,
			reason: "proxy_pro_required",
		};
		stubFetch(() => json(200, { error }));
		expect((await authNetworkClient(buildAuthParams(), "jwt")).error).toEqual(error);

		for (const body of [{ error }, { error: "Hosted proxies are part of Pro.", reason: "proxy_pro_required" }]) {
			for (const status of [402, 403]) {
				stubFetch(() => json(status, body));
				expect((await authNetworkClient(buildAuthParams(), "jwt")).error, String(status)).toMatchObject({
					message: "Hosted proxies are part of Pro.",
					reason: "proxy_pro_required",
				});
			}
		}
		stubFetch(() => json(402, { error: "limit" }));
		expect((await authNetworkClient(buildAuthParams(), "jwt")).error).not.toHaveProperty("reason");
	});

	it("resolves a network failure as an error result, without replaying the POST", async () => {
		const calls = stubFetch(() => {
			throw new TypeError("Failed to fetch");
		});
		const result = await authNetworkClient(buildAuthParams(), "jwt");
		expect(calls).toHaveLength(1);
		expect(result.proxy_config_result).toBeNull();
		expect(result.error?.client_limit_exceeded).toBe(false);
		expect(result.error?.message).toBeTruthy();
	});
});

describe("bridge removeNetworkClient", () => {
	it("POSTs the client id to /network/remove-client with the given jwt", async () => {
		const calls = stubFetch(() => json(200, {}));
		await removeNetworkClient("client-1", "network.jwt");
		expect(calls[0].url).toBe("https://api.bringyour.com/network/remove-client");
		expect(calls[0].method).toBe("POST");
		expect(calls[0].headers.get("Authorization")).toBe("Bearer network.jwt");
		expect(calls[0].body).toEqual({ client_id: "client-1" });
	});

	// A client that is not removed stays active on the server, counting against
	// the network's proxy cap, so a failure that a retry can fix answers false
	// (the caller keeps the client pending, utils/client-release.ts). It used to
	// resolve undefined for every outcome, and the client was forgotten.
	it("never rejects, and says whether the release needs a retry", async () => {
		stubFetch(() => json(200, {}));
		await expect(removeNetworkClient("c", "jwt")).resolves.toBe(true);
		// a refusal will not change on a retry
		stubFetch(() => json(401, {}));
		await expect(removeNetworkClient("c", "jwt")).resolves.toBe(true);
		stubFetch(() => json(503, {}));
		await expect(removeNetworkClient("c", "jwt")).resolves.toBe(false);
		stubFetch(() => json(429, {}));
		await expect(removeNetworkClient("c", "jwt")).resolves.toBe(false);
		stubFetch(() => {
			throw new TypeError("offline");
		});
		await expect(removeNetworkClient("c", "jwt")).resolves.toBe(false);
	});
});

describe("fetchIpInfo", () => {
	it("reads /my-ip-info from the api-v4 host, unauthenticated", async () => {
		vi.resetModules();
		const calls = stubFetch(() =>
			json(200, {
				info: { ip: "203.0.113.9", location: { city: "Berlin", region: "Berlin", country: { code: "de", name: "Germany" } } },
				connected_to_network: true,
			}),
		);
		const { fetchIpInfo } = await import("../src/utils/ip-info");
		expect(await fetchIpInfo()).toEqual({
			ip: "203.0.113.9",
			city: "Berlin",
			region: "Berlin",
			countryCode: "DE",
			countryName: "Germany",
			connectedToNetwork: true,
		});
		expect(calls[0].url).toBe("https://api-v4.bringyour.com/my-ip-info");
		expect(calls[0].method).toBe("GET");
		expect(calls[0].headers.get("Authorization")).toBeNull();
	});

	it("rejects on a non-2xx, once (no retry)", async () => {
		vi.resetModules();
		const calls = stubFetch(() => json(503, {}));
		const { fetchIpInfo } = await import("../src/utils/ip-info");
		await expect(fetchIpInfo()).rejects.toThrow();
		expect(calls).toHaveLength(1);
	});
});

describe("bridge networkProxyList", () => {
	it("reads the network's proxies with its plan, and answers the device limit from the same list", async () => {
		const list = {
			clients: [{ client_id: "mine", client_limit: { client_limit_exceeded: true, upgrade_required: true } }],
			plan: { pro: false, hosted_proxies: "grace", hosted_proxies_end_time: "2030-01-31T09:00:00Z" },
		};
		const calls = stubFetch(() => json(200, list));

		const read = await networkProxyList("network.jwt");

		expect(read).toMatchObject(list);
		expect(calls.map((call) => [call.method, call.url, call.headers.get("Authorization")])).toEqual([
			["GET", "https://api.bringyour.com/network/proxies", "Bearer network.jwt"],
		]);
		expect(await proxyClientLimit("network.jwt", "mine", read ?? undefined)).toBe("upgrade");
		expect(calls).toHaveLength(1);
	});

	it("null when it does not come back", async () => {
		stubFetch(() => json(500, { error: "no" }));
		expect(await networkProxyList("jwt")).toBeNull();
		stubFetch(() => {
			throw new TypeError("Failed to fetch");
		});
		expect(await networkProxyList("jwt")).toBeNull();
	});
});

describe("bridge issueWelcomeOffer", () => {
	const END = Date.UTC(2030, 0, 20);
	const offer = { state: "active", percent_off: 25, expires_at: new Date(END).toISOString() };

	it("asks once, as the network, with where it is shown, and reads the offer as it stands", async () => {
		const calls = stubFetch(() => json(200, { offer }));
		expect(await issueWelcomeOffer("network.jwt", "extension")).toEqual({ state: "active", percentOff: 25, expiresAt: END });
		expect(calls.map((call) => [call.method, call.url, call.headers.get("Authorization"), call.body])).toEqual([
			["POST", "https://api.bringyour.com/onboarding/offer/issue", "Bearer network.jwt", { surface: "extension" }],
		]);
	});

	it("tells a refusal from an answer that did not come", async () => {
		for (const message of ["The welcome offer is not available.", "Unknown surface."]) {
			stubFetch(() => json(200, { error: { message } }));
			expect(await issueWelcomeOffer("jwt", "extension"), message).toMatchObject({ state: "refused" });
		}
		for (const lost of [() => json(429, {}), () => json(500, {}), () => json(200, {})]) {
			stubFetch(lost);
			expect(await issueWelcomeOffer("jwt", "extension")).toBeNull();
		}
	});
});

describe("bridge proOffer", () => {
	const NOW = Date.UTC(2030, 0, 15);
	const PRICES = { currency: "USD", yearly_usd: 48, yearly_trial_days: 9, offer_eligible: false };
	const WELCOME = {
		state: "active",
		expires_at: new Date(NOW + 1000).toISOString(),
		percent_off: 25,
		first_year_usd: 36,
	};

	it("is the server's price and trial, asked as the network, and the balance is not read for it", async () => {
		const calls = stubFetch(() => json(200, PRICES));
		expect(await proOffer("network.jwt", NOW)).toMatchObject({ yearlyPrice: 48, trialDays: 9, buttonKey: "start_free_trial" });
		expect(calls.map((call) => [call.url, call.headers.get("Authorization")])).toEqual([
			["https://api.bringyour.com/subscription/stripe/prices", "Bearer network.jwt"],
		]);
	});

	it("while checkout applies the welcome offer, the first year's price comes from the balance", async () => {
		const eligible = { ...PRICES, offer_eligible: true };
		stubFetch(({ url }) => json(200, url.includes("/stripe/prices") ? eligible : { onboarding_offer: WELCOME }));
		expect(await proOffer("jwt", NOW)).toMatchObject({
			firstYearPrice: 36,
			percentOff: 25,
			offerEndTime: NOW + 1000,
			termsKey: "offer_terms_first_year",
		});

		// a balance that does not come back: no price is said, and Pro is offered all the same
		stubFetch(({ url }) => (url.includes("/stripe/prices") ? json(200, eligible) : json(500, {})));
		expect(await proOffer("jwt", NOW)).toMatchObject({ termsKey: "", buttonKey: "start_free_trial" });
	});

	it("an offer the balance still has, which checkout does not apply, is the regular price", async () => {
		stubFetch(({ url }) => json(200, url.includes("/stripe/prices") ? PRICES : { onboarding_offer: WELCOME }));
		expect(await proOffer("jwt", NOW)).toMatchObject({ firstYearPrice: 0, percentOff: 0, termsKey: "plan_terms_yearly" });
	});

	it("null when the prices do not come back", async () => {
		stubFetch(() => json(200, { error: { message: "no" } }));
		expect(await proOffer("jwt", NOW)).toBeNull();
		stubFetch(() => json(500, {}));
		expect(await proOffer("jwt", NOW)).toBeNull();
	});
});
