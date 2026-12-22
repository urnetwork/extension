// The device limit (owner approval 2026-12-21). A hosted proxy counts toward
// the network's concurrent client limit when it goes active (pro.yml
// concurrent_clients, 2 on the free plan), so a free user whose two other
// devices are connected has the extension's proxy refused by the platform, and
// it holds off reconnecting for 15 to 20 minutes. The health check saw only a
// proxy that does not answer, and the popup said it was waiting for a
// provider. The server's proxies list now marks a proxy the limit holds off
// (GET /network/proxies, the proxy's client_limit, server 2026-12-21): when a
// run would report the proxy unanswered or unreachable, it asks the list, and
// reports client_limit instead, with what the popup offers (Get Pro when UR
// Pro lifts the limit, else free a slot). Nothing else changes: the proxy
// stays set, the checks go on, and the first that passes ends it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeHarness, makeJwt, NETWORK_ID, type BridgeHarness } from "./bridge/harness";
import { installChromeMock } from "./chrome-mock";
import { minuteSchedule } from "./health-schedule";
import {
	ConnectionManager,
	type ClientLimitAlert,
	type ConnectionStatus,
} from "../src/utils/connection-manager";
import { proxyClientLimit } from "../src/bridge/api";
import type { ConnectLocation } from "../src/utils/sdk-types";

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });
const location1 = { connect_location_id: { location_id: "location-1" } } as ConnectLocation;

function clientId(n: number): string {
	return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function provisioned(n: number) {
	return {
		by_client_jwt: makeJwt({ client_id: clientId(n) }),
		proxy_config_result: {
			auth_token: `SIGNED${n}`,
			instance_id: `aaaaaaaa-bbbb-cccc-dddd-${n.toString(16).padStart(12, "0")}`,
			proxy_host: "proxy.example.ur",
			https_proxy_port: 8443,
			api_base_url: "https://api.proxy.example.ur:8444",
		},
	};
}

function failProbes(): void {
	vi.stubGlobal("fetch", async () => {
		throw new Error("no answer");
	});
}

describe("the health check at the device limit", () => {
	let h: BridgeHarness;
	let health: typeof import("../src/utils/proxy-health");
	let clock: ReturnType<typeof minuteSchedule>;
	const sleep = async (ms: number) => {
		clock.advance(ms);
	};
	const check = () => health.checkAfterConnect(health.defaultProxyHealthSettings(), clock.now, sleep);
	const popupMessages = () =>
		h.chrome.runtimeMessages.filter((m) => (m as { type?: string }).type === "PROXY_HEALTH");

	beforeEach(async () => {
		h = await createBridgeHarness();
		h.chrome.seedStorage({ by_jwt: JWT });
		h.api.authNetworkClient.mockImplementation(async () => provisioned(1));
		health = await import("../src/utils/proxy-health");
		clock = minuteSchedule(health);
		expect((await h.bridge.connectFromPopup(location1)).ok).toBe(true);
		failProbes();
	});

	it("a connect's check finds no answer, and the limit holds the proxy off: client_limit, the proxy kept", async () => {
		h.api.proxyClientLimit.mockImplementation(async () => "upgrade");

		expect(await check()).toBe("client_limit");

		// asked about the install's own client, with the network's jwt
		expect(h.api.proxyClientLimit).toHaveBeenCalledWith(JWT, clientId(1));
		expect(h.chrome.getStored("proxy_health_report")).toBe("client_limit");
		expect(h.chrome.getStored("proxy_client_limit")).toBe("upgrade");
		expect(h.chrome.getStored("proxy_health_failures")).toBe(1);
		expect(h.chrome.proxyValue()).toMatchObject({ mode: "fixed_servers" });
		expect(popupMessages()).toEqual([{ type: "PROXY_HEALTH", outcome: "client_limit", prompt: "upgrade" }]);
	});

	it("no hold on the proxy: the wait for a provider, as before", async () => {
		h.api.proxyClientLimit.mockImplementation(async () => "none");

		expect(await check()).toBe("unanswered");

		expect(h.chrome.getStored("proxy_health_report")).toBe("unanswered");
		expect(h.chrome.getStored("proxy_client_limit")).toBeUndefined();
		expect(popupMessages()).toEqual([{ type: "PROXY_HEALTH", outcome: "unanswered" }]);
	});

	it("a list that does not come back, with no hold reported: the wait for a provider", async () => {
		expect(await check()).toBe("unanswered");
		expect(h.chrome.getStored("proxy_client_limit")).toBeUndefined();
	});

	it("at the third failure: client_limit in place of unreachable, and the client marked as any failed one", async () => {
		h.api.proxyClientLimit.mockImplementation(async () => "remove_client");
		await clock.check();
		await clock.check();
		// below the threshold the list is not asked
		expect(h.api.proxyClientLimit).not.toHaveBeenCalled();

		expect(await clock.check()).toBe("client_limit");

		expect(h.chrome.getStored("proxy_health_report")).toBe("client_limit");
		expect(h.chrome.getStored("proxy_client_limit")).toBe("remove_client");
		expect(h.chrome.getStored("proxy_failed_client_id")).toBe(clientId(1));
		expect(h.chrome.proxyValue()).toMatchObject({ mode: "fixed_servers" });
		expect(popupMessages().at(-1)).toEqual({ type: "PROXY_HEALTH", outcome: "client_limit", prompt: "remove_client" });
	});

	it("a list that does not come back keeps the hold it reported; one that says no hold ends it", async () => {
		h.api.proxyClientLimit.mockImplementation(async () => "upgrade");
		await check();
		h.api.proxyClientLimit.mockImplementation(async () => null);
		await clock.check();

		expect(await clock.check()).toBe("client_limit");
		expect(h.chrome.getStored("proxy_client_limit")).toBe("upgrade");

		h.api.proxyClientLimit.mockImplementation(async () => "none");
		expect(await clock.check()).toBe("unreachable");
		expect(h.chrome.getStored("proxy_health_report")).toBe("unreachable");
		expect(h.chrome.getStored("proxy_client_limit")).toBeUndefined();
	});

	it("a passing check ends it, and tells the popup", async () => {
		h.api.proxyClientLimit.mockImplementation(async () => "upgrade");
		await check();

		vi.stubGlobal("fetch", async () => ({ ok: true }));
		expect(await clock.check()).toBe("healthy");

		expect(h.chrome.getStored("proxy_health_report")).toBeUndefined();
		expect(h.chrome.getStored("proxy_client_limit")).toBeUndefined();
		expect(popupMessages().at(-1)).toEqual({ type: "PROXY_HEALTH", outcome: "healthy" });
	});

	it("a disconnect ends it", async () => {
		h.api.proxyClientLimit.mockImplementation(async () => "upgrade");
		await check();

		await h.bridge.disconnectFromPopup();

		expect(h.chrome.getStored("proxy_health_report")).toBeUndefined();
		expect(h.chrome.getStored("proxy_client_limit")).toBeUndefined();
	});

	it("out of data is said first, and the list is not asked", async () => {
		h.api.subscriptionBalance.mockImplementation(async () => ({ balanceByteCount: 0, pro: false }));
		h.api.proxyClientLimit.mockImplementation(async () => "upgrade");

		expect(await check()).toBe("out_of_balance");

		expect(h.api.proxyClientLimit).not.toHaveBeenCalled();
		expect(h.chrome.getStored("proxy_health_report")).toBe("out_of_balance");
	});
});

describe("the popup at the device limit", () => {
	let h: BridgeHarness;
	let health: typeof import("../src/utils/proxy-health");
	let forwarded = 0;

	beforeEach(async () => {
		h = await createBridgeHarness();
		h.chrome.seedStorage({ by_jwt: JWT });
		let next = 1;
		h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
		health = await import("../src/utils/proxy-health");
		forwarded = 0;
		failProbes();
	});

	function popupManager() {
		const statuses: ConnectionStatus[] = [];
		const limits: Array<ClientLimitAlert | null> = [];
		const manager = new ConnectionManager(
			{
				onStatusChange: (s) => statuses.push(s),
				onProxyChange: () => {},
				onError: () => {},
				onClientLimit: (a) => limits.push(a),
			},
			async (msg) => {
				if (msg.type === "POPUP_CONNECT") {
					const outcome = await h.bridge.connectFromPopup(location1);
					return outcome.ok ? { success: true, session: outcome.session } : { success: false };
				}
				if (msg.type === "POPUP_DISCONNECT") {
					const session = await h.bridge.disconnectFromPopup();
					return { success: true, session, view: await h.bridge.proxyViewForPopup() };
				}
				return undefined;
			},
		);
		return { manager, statuses, limits };
	}

	function forwardSent() {
		const sent = h.chrome.runtimeMessages.slice(forwarded);
		forwarded = h.chrome.runtimeMessages.length;
		for (const msg of sent) {
			for (const listener of [...h.chrome.onMessageListeners]) listener(msg as Record<string, unknown>);
		}
	}

	async function heldAtTheLimit(prompt: "upgrade" | "remove_client") {
		h.api.proxyClientLimit.mockImplementation(async () => prompt);
		const schedule = minuteSchedule(health);
		for (let i = 0; i < 3; i++) await schedule.check();
		return schedule;
	}

	it("an open popup shows the device limit, and the proxy holds", async () => {
		const popup = popupManager();
		await popup.manager.connect(location1);

		await heldAtTheLimit("upgrade");
		forwardSent();

		expect(popup.manager.getStatus()).toBe("client_limit");
		expect(popup.limits.at(-1)).toEqual({ prompt: "upgrade", held: true });
		expect(h.chrome.proxyValue()).toMatchObject({ mode: "fixed_servers" });
	});

	it("a popup that opens during it shows it at once, with its prompt", async () => {
		await popupManager().manager.connect(location1);
		await heldAtTheLimit("remove_client");

		const reopened = popupManager();
		await reopened.manager.reattach(await h.bridge.proxyViewForPopup());

		expect(reopened.manager.getStatus()).toBe("client_limit");
		expect(reopened.limits.at(-1)).toEqual({ prompt: "remove_client", held: true });
	});

	it("a passing check: Connected, and the notice goes", async () => {
		const popup = popupManager();
		await popup.manager.connect(location1);
		const schedule = await heldAtTheLimit("upgrade");
		forwardSent();

		vi.stubGlobal("fetch", async () => ({ ok: true }));
		await schedule.check();
		forwardSent();

		expect(popup.manager.getStatus()).toBe("connected");
		expect(popup.limits.at(-1)).toBeNull();
	});

	it("a Disconnect is the user's, and keeps the notice and its Get Pro", async () => {
		const popup = popupManager();
		await popup.manager.connect(location1);
		await heldAtTheLimit("upgrade");
		forwardSent();

		await popup.manager.disconnect();

		expect(popup.manager.getStatus()).toBe("idle");
		expect(popup.limits.at(-1)).toEqual({ prompt: "upgrade", held: false });
	});

	it("a report without a readable prompt offers no upgrade", async () => {
		const popup = popupManager();
		await popup.manager.connect(location1);

		for (const listener of [...h.chrome.onMessageListeners]) listener({ type: "PROXY_HEALTH", outcome: "client_limit" });

		expect(popup.manager.getStatus()).toBe("client_limit");
		expect(popup.limits.at(-1)).toEqual({ prompt: "remove_client", held: true });
	});
});

// GET /network/proxies at the wire: the proxy's client_limit is the refusal
// client creation gives at the limit (client_limit_exceeded, upgrade_required)
describe("bridge proxyClientLimit", () => {
	const json = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	let calls: Array<{ url: string; authorization: string | null }>;

	function answer(respond: () => Response) {
		calls = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), authorization: new Headers(init?.headers).get("Authorization") });
			return respond();
		});
	}

	beforeEach(() => {
		installChromeMock();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("reads the install's proxy in the network's list, with the network's jwt", async () => {
		answer(() =>
			json(200, {
				clients: [
					{ client_id: "other", client_limit: { client_limit_exceeded: true, message: "m" } },
					{
						client_id: "mine",
						client_limit: { client_limit_exceeded: true, upgrade_required: true, message: "m" },
					},
				],
			}),
		);

		expect(await proxyClientLimit("network.jwt", "mine")).toBe("upgrade");
		expect(calls).toEqual([{ url: "https://api.bringyour.com/network/proxies", authorization: "Bearer network.jwt" }]);
	});

	it("no upgrade lifts it: remove_client", async () => {
		answer(() => json(200, { clients: [{ client_id: "mine", client_limit: { client_limit_exceeded: true } }] }));
		expect(await proxyClientLimit("network.jwt", "mine")).toBe("remove_client");
	});

	it("no hold, no such proxy, or a server before the field: none", async () => {
		answer(() => json(200, { clients: [{ client_id: "mine" }, { client_id: "other", client_limit: { client_limit_exceeded: true } }] }));
		expect(await proxyClientLimit("network.jwt", "mine")).toBe("none");
		expect(await proxyClientLimit("network.jwt", "gone")).toBe("none");
	});

	it("a list that does not come back: null", async () => {
		answer(() => json(500, { error: "no" }));
		expect(await proxyClientLimit("network.jwt", "mine")).toBeNull();
		answer(() => json(200, {}));
		expect(await proxyClientLimit("network.jwt", "mine")).toBeNull();
	});
});
