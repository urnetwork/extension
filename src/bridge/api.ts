// URnetwork api calls for the background bridge service, over the sdk's
// generated api client (utils/api-client.ts). The popup uses the SDK React
// hooks for the same endpoints; the background service worker calls them
// directly with the network token (utils/network-credential.ts), passed in per
// call.
import { isURNetworkApiError, proOfferFor, type OpenAPI, type ProOffer } from "@urnetwork/sdk/client";
import { extensionApiClient } from "../utils/api-client";
import type { BalanceReading, CryptoTermReading } from "../utils/out-of-balance";
import type { AuthNetworkClientArgs } from "../utils/sdk-types";
import type { HostedProxiesPlan } from "@urnetwork/sdk/client";

export type BridgeProxyConfigResult = {
	auth_token?: string;
	// Exact hosted DeviceLocal identity. DeviceRemote pairing is strict: callers
	// must never synthesize or substitute this value.
	instance_id?: string;
	proxy_host?: string;
	https_proxy_port?: number;
	// device-rpc endpoint base: https://api.<proxy_host>:<api_port>
	api_base_url?: string;
	api_port?: number;
	expiration_time?: string;
	keepalive_seconds?: number;
};

export type BridgeAuthClientError = {
	message: string;
	client_limit_exceeded?: boolean;
	upgrade_required?: boolean;
	// why it was refused, when the server names it: "proxy_pro_required", hosted
	// proxies are part of Pro (utils/hosted-proxies.ts). Decided on before the
	// flags.
	reason?: string;
};

export type BridgeAuthClientResult = {
	by_client_jwt?: string;
	proxy_config_result: BridgeProxyConfigResult | null;
	error?: BridgeAuthClientError | null;
};

// the server's own reason in an error body, if it gave one
function bodyReason(body: unknown): string | null {
	if (typeof body !== "object" || body === null) return null;
	const error = (body as { error?: unknown }).error;
	if (typeof error === "string" && error !== "") return error;
	if (typeof error === "object" && error !== null) {
		const message = (error as { message?: unknown }).message;
		if (typeof message === "string" && message !== "") return message;
	}
	return null;
}

// why it was refused, when the body names it: {error: {reason}} or {reason}
function refusalReason(body: unknown): string | undefined {
	if (typeof body !== "object" || body === null) return undefined;
	const { error, reason } = body as { error?: unknown; reason?: unknown };
	const named = typeof error === "object" && error !== null ? (error as { reason?: unknown }).reason : undefined;
	return [named, reason].find((value): value is string => typeof value === "string" && value !== "");
}

export async function authNetworkClient(
	args: AuthNetworkClientArgs,
	byJwt: string,
): Promise<BridgeAuthClientResult> {
	try {
		// buildAuthParams shapes the Go struct (sdk/js/src/generated/types.ts):
		// the same JSON the spec describes, with nulls and the proxy flags
		// (enable_socks, enable_http, …) the spec's schema leaves out. Re-typed
		// here, at the wire, like the sdk's own URNetworkAPI does.
		const result = await extensionApiClient().authNetworkClient(
			args as unknown as OpenAPI.AuthNetworkClientArgs,
			{ token: byJwt },
		);
		// a handled failure is a 200 with an `error` field
		return {
			...result,
			proxy_config_result: (result.proxy_config_result ?? null) as BridgeProxyConfigResult | null,
			error: result.error
				? { ...result.error, message: result.error.message ?? "Auth network client failed" }
				: null,
		};
	} catch (error) {
		if (isURNetworkApiError(error) && error.kind === "http") {
			// 402 is the plan-limit signal (see AuthNetworkClientError.UpgradeRequired)
			// from servers before 2026-11-10, which quoted x402 terms to every caller
			// that named no app; a server now quotes only a caller that asks
			// (X-UR-X402: 1, never sent here) and answers the extension 200 with the
			// refusal. Either way the reason is in the body ({error: "..."} from
			// x402, or {error: {message}}), which the page shows as is
			const planLimit = error.status === 402;
			// whatever the status, a refusal that names its reason keeps it: it is
			// decided on before the flags
			const reason = refusalReason(error.body);
			return {
				proxy_config_result: null,
				error: {
					message: bodyReason(error.body) ?? `HTTP error! status: ${error.status}`,
					client_limit_exceeded: planLimit,
					upgrade_required: planLimit,
					...(reason ? { reason } : {}),
				},
			};
		}
		return {
			proxy_config_result: null,
			error: {
				message: error instanceof Error ? error.message : "Auth network client failed",
				client_limit_exceeded: false,
			},
		};
	}
}

// The ids of the network's active hosted proxies (GET /network/proxies), or
// null when the list did not come back. Asked only after the health check gave
// up on the install's client, to tell a client the server removed from one it
// still has: the list walks the network's active clients, so it is not read on
// every connect.
export async function activeProxyClientIds(byJwt: string): Promise<Set<string> | null> {
	try {
		const result = await extensionApiClient().networkProxies({ token: byJwt });
		if (!Array.isArray(result?.clients)) return null;
		return new Set(
			result.clients
				.map((client) => client.client_id)
				.filter((clientId): clientId is string => typeof clientId === "string" && clientId !== ""),
		);
	} catch {
		return null;
	}
}

// The network's hosted proxies as GET /network/proxies answers them, with its
// plan: what the server says about hosted proxies being part of Pro
// (utils/hosted-proxies.ts), and each proxy's hold at the device limit
// (proxyClientLimit). null when the list did not come back.
export type NetworkProxies = {
	clients?: OpenAPI.NetworkClientsResult["clients"] | null;
	plan?: HostedProxiesPlan | null;
};

export async function networkProxyList(byJwt: string): Promise<NetworkProxies | null> {
	try {
		const result = await extensionApiClient().networkProxies({ token: byJwt });
		return typeof result === "object" && result !== null ? (result as NetworkProxies) : null;
	} catch {
		return null;
	}
}

// What a year of Pro costs the network, and the free trial it starts with, as
// checkout charges it (GET /subscription/stripe/prices). While checkout takes
// the network's welcome offer off the first year, the balance says that year's
// price. null when the prices did not come back: no price is said then.
export async function proOffer(byJwt: string, now: number): Promise<ProOffer | null> {
	const options = { token: byJwt };
	try {
		const prices = await extensionApiClient().stripePrices(undefined, options);
		const balance = prices?.offer_eligible
			? await extensionApiClient()
					.subscriptionBalance(undefined, options)
					.catch(() => null)
			: null;
		return proOfferFor(prices, balance?.onboarding_offer, now);
	} catch {
		return null;
	}
}

// What the concurrent client limit does to the install's hosted proxy, as the
// network's proxies list says (GET /network/proxies, the proxy's
// `client_limit`, server 2026-12-21): the network's connected devices fill its
// plan's limit and the proxy is not one of them, so the platform refuses its
// connection and its traffic waits. "upgrade": UR Pro lifts the limit (the
// refusal's upgrade_required); "remove_client": no upgrade does (Pro at its
// limit, an Embed allowance), and a slot has to be freed. "none": the list
// came back without a hold on the proxy, or without the proxy. null: the list
// did not come back. Asked only when the health check finds the proxy not
// answering (utils/proxy-health.ts), as the balance is; `list` is the list
// when the check has just read it.
export type ProxyClientLimit = "upgrade" | "remove_client";

export async function proxyClientLimit(
	byJwt: string,
	clientId: string,
	list?: NetworkProxies,
): Promise<ProxyClientLimit | "none" | null> {
	try {
		const result: NetworkProxies = list ?? (await extensionApiClient().networkProxies({ token: byJwt }));
		if (!Array.isArray(result?.clients)) return null;
		const client = result.clients.find((client) => client.client_id === clientId);
		// newer than the sdk's generated types: read at the wire
		const limit = (client as { client_limit?: unknown } | undefined)?.client_limit;
		if (typeof limit !== "object" || limit === null) return "none";
		const { client_limit_exceeded: exceeded, upgrade_required: upgrade } = limit as {
			client_limit_exceeded?: unknown;
			upgrade_required?: unknown;
		};
		if (exceeded !== true) return "none";
		return upgrade === true ? "upgrade" : "remove_client";
	} catch {
		return null;
	}
}

// The network's data balance (GET /subscription/balance), or null when it did
// not come back. Read when a health check fails, to tell an account with no
// data left, whose proxy carries nothing until data is available again, from
// a proxy that does not answer (utils/proxy-health.ts). Pro is what ur.io
// counts as Pro (its AuthContext isPro): an in-window Pro balance, or the Pro
// plan, whose wire name stays "supporter".
export async function subscriptionBalance(byJwt: string): Promise<BalanceReading | null> {
	try {
		const result = await extensionApiClient().subscriptionBalance(undefined, { token: byJwt });
		const balanceByteCount = Number(result?.balance_byte_count);
		if (!Number.isFinite(balanceByteCount)) return null;
		const pro =
			(result.active_transfer_balances ?? []).some((balance) => balance?.pro === true) ||
			(typeof result.current_subscription?.plan === "string" &&
				result.current_subscription.plan.toLowerCase() === "supporter");
		// the day's starting balance, which the low-data alert measures against
		// (utils/data-plan-alerts.ts); 0 when the server left it out
		const start = Number(result.start_balance_byte_count);
		return {
			balanceByteCount,
			pro,
			startBalanceByteCount: Number.isFinite(start) && 0 < start ? start : 0,
			cryptoTerm: cryptoTermReading(result.crypto_term),
		};
	} catch {
		return null;
	}
}

// The balance's crypto_term, when both of its times read (the Pro-ending alert
// never asks for a crypto renewal before the term ends: utils/data-plan-alerts.ts)
function cryptoTermReading(term: OpenAPI.CryptoTerm | undefined): CryptoTermReading | null {
	if (!term) return null;
	const termEndTime = Date.parse(term.term_end_time);
	const graceEndTime = Date.parse(term.grace_end_time);
	if (!Number.isFinite(termEndTime) || !Number.isFinite(graceEndTime)) return null;
	return { termEndTime, graceEndTime };
}

// The welcome offer as POST /onboarding/offer/issue answers it: its state at
// the server's now (active, redeemed or expired), its percent off the first
// year, and when it expires, ms. WELCOME_OFFER_REFUSED is the state of a network
// that was issued none.
export type WelcomeOfferReading = { state: string; percentOff: number; expiresAt: number };

export const WELCOME_OFFER_REFUSED = "refused";

// Issues the network's welcome offer from `surface`, or reads the one it was
// issued before: the call is idempotent, issues once per network, and never
// issues an expired offer again (server controller/onboarding_controller.go).
// WELCOME_OFFER_REFUSED when the server issues none (the in-app holdout, its
// other rules, the offer turned off, a server that does not know the surface:
// "Unknown surface."). Null when no answer came back.
export async function issueWelcomeOffer(byJwt: string, surface: string): Promise<WelcomeOfferReading | null> {
	try {
		// the generated args type lists the surfaces of the spec it was made from;
		// out_of_data (SPEC.md, server contract 1) and extension are newer
		const result = await extensionApiClient().onboardingOfferIssue(
			{ surface } as unknown as OpenAPI.OnboardingOfferIssueArgs,
			{ token: byJwt },
		);
		if (result?.error) return { state: WELCOME_OFFER_REFUSED, percentOff: 0, expiresAt: 0 };
		const offer = result?.offer;
		if (!offer) return null;
		const expiresAt = Date.parse(offer.expires_at);
		const percentOff = Number(offer.percent_off);
		return {
			state: typeof offer.state === "string" ? offer.state : "",
			percentOff: Number.isFinite(percentOff) ? percentOff : 0,
			expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
		};
	} catch {
		return null;
	}
}

// One store's window of Pro as GET /subscription/details lists it: when it
// ends (ms; NaN when unreadable), and whether the store bills again then
// (autoRenew null: the store lookup failed, so not known).
export type SubscriptionWindow = {
	store: string;
	endTime: number;
	autoRenew: boolean | null;
	cancelAtPeriodEnd: boolean;
	// yearly | monthly | "" when the store did not say
	cadence: string;
	// the window is in a store's free trial (the entry's `trial`)
	trial: boolean;
};

// Every store billing the network, or null when the details did not come back.
// Read for a Pro network only, at most every few hours (the server asks each
// store, and caches the answer for a minute): utils/data-plan-alerts.ts.
export async function subscriptionWindows(byJwt: string): Promise<SubscriptionWindow[] | null> {
	try {
		const result = await extensionApiClient().subscriptionDetails(undefined, { token: byJwt });
		if (!Array.isArray(result?.subscriptions)) return null;
		return result.subscriptions.map((entry) => ({
			store: typeof entry?.store === "string" ? entry.store : "",
			endTime: typeof entry?.end_time === "string" ? Date.parse(entry.end_time) : Number.NaN,
			autoRenew: entry?.auto_renew === true ? true : entry?.auto_renew === false ? false : null,
			cancelAtPeriodEnd: entry?.cancel_at_period_end === true,
			cadence: typeof entry?.cadence === "string" ? entry.cadence.toLowerCase() : "",
			// newer than the generated type: the store's free trial, while the
			// entry is in it (server subscription_trial_status.go)
			trial: isTrial((entry as { trial?: unknown } | undefined)?.trial),
		}));
	} catch {
		return null;
	}
}

function isTrial(trial: unknown): boolean {
	return typeof trial === "object" && trial !== null;
}

// Never rejects. Resolves false when the release did not reach the server, or
// met a server error, and is worth retrying: a client that is not removed
// stays active until the server's idle reap (about 30 days after its last
// use), counting against the network's cap of active proxies, so the caller
// keeps it pending (utils/client-release.ts). A refusal (4xx, or a handled
// error in the body) will not change on a retry and resolves true.
export async function removeNetworkClient(clientId: string, byJwt: string): Promise<boolean> {
	try {
		await extensionApiClient().removeNetworkClient({ client_id: clientId }, { token: byJwt });
		return true;
	} catch (error) {
		if (isURNetworkApiError(error) && error.kind === "http") {
			return error.status < 500 && error.status !== 429;
		}
		return false;
	}
}
