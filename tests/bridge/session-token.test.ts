// The network token is held for the browser's session only
// (src/utils/network-credential.ts): in chrome.storage.session, never in
// chrome.storage.local. What is stored is who is signed in, so after a restart
// the extension is signed in without a token: its hosted proxy, connect and
// disconnect go on, and what asks the server about the account needs a new
// sign-in. An older version's stored token is moved at the first start, and
// exchanged for a new session's.
//
// Driven through the bridge's real wire contract (tests/bridge/harness.ts),
// with the real sdk client over a fake api (tests/bridge/fake-api.ts).
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBridgeHarness,
	makeJwt,
	NETWORK_ID,
	OTHER_NETWORK_ID,
	type BridgeHarness,
	type FakePort,
	type LiveSessionSeed,
} from "./harness";
import { networkToken, noAnswer, serveApi, type ApiRoute, type FakeApi } from "./fake-api";
import { installChromeMock, SYSTEM_PROXY, type ChromeMock } from "../chrome-mock";
import { FIXED_IP_WEB } from "../performance-profiles";
import type { ConnectLocation } from "../../src/utils/sdk-types";

// Must match src/utils (pinned here: durable state in the user's browser).
const OWN_SESSION_KEY = "own_session_id";
const EARLIER_KEY = "earlier_sessions";
const NETWORK_KEY = "signed_in_network";
const MIGRATION_ALARM = "urn-own-sign-in-migrate";

// synthetic session ids (no production identity)
const SESSION_A = "0a0a0a0a-0000-4000-8000-00000000000a";
const SESSION_B = "0b0b0b0b-0000-4000-8000-00000000000b";

const token = (sessionId: string, networkId = NETWORK_ID, userId = "user-1") =>
	networkToken({ network_id: networkId, network_name: "testnet", user_id: userId, session_id: sessionId });
const TOKEN_A = token(SESSION_A);
const TOKEN_B = token(SESSION_B);

const CREATE = "POST /auth/code-create";
const REDEEM = "POST /auth/code-login";
const RENEW = "POST /auth/network-refresh";
const REVOKE = "POST /network/revoke-session";

const redeemsFor = (jwt: string): Record<string, ApiRoute> => ({
	[CREATE]: () => ({ json: { auth_code: "code-1" } }),
	[REDEEM]: () => ({ json: { by_jwt: jwt } }),
	[REVOKE]: () => ({ json: { operation_id: "op", status: "revoked", state: "enforced" } }),
});

const revokes = (api: FakeApi) =>
	api.callsTo(REVOKE).map((call) => [call.body?.session_id, call.authorization]);

const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

// nothing in chrome.storage.local holds the token, nor any part that signs it
function expectNoneStored(mock: ChromeMock, ...tokens: string[]) {
	const stored = JSON.stringify([...mock.storageData]);
	for (const jwt of tokens) expect(stored).not.toContain(jwt);
	expect(mock.storageData.has("by_jwt")).toBe(false);
}

function provisioned(n: number) {
	return {
		by_client_jwt: makeJwt({ client_id: `client-${n}` }),
		proxy_config_result: {
			auth_token: `SIGNED${n}`,
			instance_id: `aaaaaaaa-bbbb-cccc-dddd-${n.toString(16).padStart(12, "0")}`,
			proxy_host: "proxy.example.ur",
			https_proxy_port: 8443,
			api_base_url: "https://api.proxy.example.ur:8444",
		},
	};
}

let h: BridgeHarness;
let app: FakePort;

beforeEach(async () => {
	h = await createBridgeHarness();
	app = h.connect();
	let next = 1;
	h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
});

afterEach(() => {
	vi.useRealTimers();
});

// signed in with a session of its own, connected through its hosted proxy
async function ownSignedIn(): Promise<LiveSessionSeed> {
	const seed = await h.seedLiveSession({ jwt: TOKEN_A });
	h.chrome.seedStorage({ [OWN_SESSION_KEY]: SESSION_A });
	return seed;
}

// the same, as a version that stored its token left it
async function storedSignIn(options: { own: boolean } = { own: true }): Promise<LiveSessionSeed> {
	const seed = await ownSignedIn();
	h.chrome.sessionData.clear();
	h.chrome.storageData.delete(NETWORK_KEY);
	h.chrome.seedStorage({ by_jwt: TOKEN_A, network_name: "testnet", sso_code: "synthetic-code" });
	if (!options.own) h.chrome.storageData.delete(OWN_SESSION_KEY);
	return seed;
}

describe("the network token is never stored", () => {
	it("by a sign-in with a code, a page's SETUP, or a renewal", async () => {
		const renewed = networkToken({ network_id: NETWORK_ID, session_id: SESSION_B, jti: "renewal" });
		const pageToken = token("0c0c0c0c-0000-4000-8000-00000000000c");
		serveApi({ ...redeemsFor(TOKEN_B), [RENEW]: () => ({ json: { by_jwt: renewed } }) });

		expect(await h.bridge.signInWithCode("code-1")).toEqual({ success: true });
		expect(h.chrome.heldToken()).toBe(TOKEN_B);
		expectNoneStored(h.chrome, TOKEN_B);

		expect(await app.request("RENEW_SESSION")).toMatchObject({ data: { status: "renewed" } });
		expect(h.chrome.heldToken()).toBe(renewed);
		expectNoneStored(h.chrome, renewed);

		expect((await app.request("SETUP", { authCode: "code-1", networkId: NETWORK_ID })).ok).toBe(true);
		expect(h.chrome.heldToken()).toBe(TOKEN_B);
		expectNoneStored(h.chrome, TOKEN_B);

		expect((await app.request("SETUP", { jwt: pageToken })).ok).toBe(true);
		expect(h.chrome.heldToken()).toBe(pageToken);
		expectNoneStored(h.chrome, pageToken);
	});

	it("nor the client token a connect is answered with", async () => {
		await ownSignedIn();
		const res = await app.request("CONNECT", { locationId: "location-1" });
		expect(res.ok).toBe(true);
		expectNoneStored(h.chrome, TOKEN_A, provisioned(1).by_client_jwt);
	});
});

describe("a sign-in an older version stored", () => {
	it("is moved out of storage at the background's start, first of all and with no request", async () => {
		vi.resetModules();
		const mock = installChromeMock();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		mock.seedStorage({
			by_jwt: TOKEN_A,
			network_name: "testnet",
			sso_code: "synthetic-code",
			[OWN_SESSION_KEY]: SESSION_A,
		});
		// a request would fail the test: tests/setup.ts
		await import("../../src/background/index");
		await settle();

		expect(mock.heldToken()).toBe(TOKEN_A);
		expectNoneStored(mock, TOKEN_A, "synthetic-code");
		expect(mock.getStored("network_name")).toBeUndefined();
		expect(mock.getStored(NETWORK_KEY)).toEqual({
			networkId: NETWORK_ID,
			userId: "user-1",
			networkName: "testnet",
			guestMode: false,
		});

		// the update and the browser's start each wake the background for it
		for (const listeners of [mock.onInstalledListeners, mock.onStartupListeners]) {
			expect(listeners).not.toEqual([]);
			mock.seedStorage({ by_jwt: TOKEN_A });
			for (const listener of listeners) listener();
			await settle();
			expectNoneStored(mock, TOKEN_A);
		}
	});

	it("is dropped when the extension holds a newer one", async () => {
		await ownSignedIn();
		h.chrome.seedStorage({ by_jwt: TOKEN_B });

		expect(await app.request("GET_USER")).toMatchObject({ data: { user: { networkId: NETWORK_ID } } });

		expect(h.chrome.heldToken()).toBe(TOKEN_A);
		expect(h.chrome.getStored(EARLIER_KEY)).toBeUndefined();
	});

	it("is removed also when it cannot be held", async () => {
		await storedSignIn();
		vi.spyOn(chrome.storage.session, "set").mockRejectedValue(new Error("no room"));

		await app.request("GET_USER");

		expectNoneStored(h.chrome, TOKEN_A);
	});

	it("is exchanged for a new session's, which signs the earlier one out; the hosted proxy stays", async () => {
		const seed = await storedSignIn();
		const api = serveApi(redeemsFor(TOKEN_B));

		expect(await h.bridge.migrateToOwnSignIn()).toBe("migrated");

		expect(api.callsTo(CREATE)[0].authorization).toBe(`Bearer ${TOKEN_A}`);
		expect(h.chrome.heldToken()).toBe(TOKEN_B);
		expect(h.chrome.getStored(OWN_SESSION_KEY)).toBe(SESSION_B);
		expect(revokes(api)).toEqual([[SESSION_A, `Bearer ${TOKEN_B}`]]);
		expect(h.chrome.getStored(EARLIER_KEY)).toBeUndefined();
		expect(h.chrome.alarms.has(MIGRATION_ALARM)).toBe(false);
		expectNoneStored(h.chrome, TOKEN_A, TOKEN_B);
		// nothing reconnected
		expect(h.chrome.getStored("bridge_session")).toEqual(seed.record);
		expect(h.chrome.proxySettingsSetCalls).toEqual([]);
		expect(h.api.removeNetworkClient).not.toHaveBeenCalled();

		// once: a later start asks nothing
		const calls = api.calls.length;
		expect(await h.bridge.migrateToOwnSignIn()).toBe("not_needed");
		expect(api.calls).toHaveLength(calls);
	});

	it("a hosted proxy that ended with its session is replaced at its location", async () => {
		const seed = await storedSignIn();
		serveApi(redeemsFor(TOKEN_B));
		h.api.activeProxyClientIds.mockResolvedValue(new Set(["another-client"]));

		expect(await h.bridge.migrateToOwnSignIn()).toBe("migrated");

		expect(h.api.activeProxyClientIds).toHaveBeenCalledWith(TOKEN_B);
		expect(h.chrome.proxyValue()).toMatchObject({ rules: { singleProxy: { host: "SIGNED1.proxy.example.ur" } } });
		expect(h.api.removeNetworkClient).toHaveBeenCalledWith(seed.record.clientId, TOKEN_B);
	});

	it("one that cannot be replaced now is replaced by the next connect", async () => {
		await storedSignIn();
		serveApi(redeemsFor(TOKEN_B));
		h.api.activeProxyClientIds.mockResolvedValue(new Set());
		h.api.authNetworkClient.mockResolvedValueOnce({ proxy_config_result: null, error: { message: "no" } });

		expect(await h.bridge.migrateToOwnSignIn()).toBe("migrated");
		expect((await app.request("CONNECT", {})).ok).toBe(true);

		expect(h.api.authNetworkClient).toHaveBeenCalledTimes(2);
		expect(h.chrome.getStored("bridge_session")).toMatchObject({ signedProxyId: "SIGNED1" });
	});

	it("an earlier session the server did not answer about is signed out by a later try", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		await storedSignIn();
		let api = serveApi({ ...redeemsFor(TOKEN_B), [REVOKE]: noAnswer });

		expect(await h.bridge.migrateToOwnSignIn()).toBe("failed");
		expect(h.chrome.heldToken()).toBe(TOKEN_B);
		expect(h.chrome.alarms.has(MIGRATION_ALARM)).toBe(true);
		// a start before the next try's time asks nothing
		expect(await h.bridge.migrateToOwnSignIn()).toBe("waiting");
		expect(api.callsTo(REVOKE)).toHaveLength(1);

		vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
		api = serveApi(redeemsFor(TOKEN_B));
		expect(await h.bridge.migrateToOwnSignIn()).toBe("not_needed");
		// no second exchange
		expect(api.callsTo(CREATE)).toEqual([]);
		expect(revokes(api)).toEqual([[SESSION_A, `Bearer ${TOKEN_B}`]]);
		expect(h.chrome.getStored(EARLIER_KEY)).toBeUndefined();
	});

	it("a browser that restarts before the exchange leaves the earlier session to the next sign-in", async () => {
		await storedSignIn();
		await app.request("GET_USER");
		h.chrome.restartBrowser();
		const api = serveApi(redeemsFor(TOKEN_B));

		expect(await h.bridge.migrateToOwnSignIn()).toBe("not_needed");
		expect(api.calls).toEqual([]);

		expect(await h.bridge.signInWithCode("code-1")).toEqual({ success: true });
		expect(revokes(api)).toEqual([[SESSION_A, `Bearer ${TOKEN_B}`]]);
	});

	it("ur.io's session, which an older install shares, is never signed out", async () => {
		await storedSignIn({ own: false });
		const api = serveApi(redeemsFor(TOKEN_B));

		expect(await h.bridge.migrateToOwnSignIn()).toBe("migrated");

		expect(api.callsTo(REVOKE)).toEqual([]);
		expectNoneStored(h.chrome, TOKEN_A, TOKEN_B);
	});

	it("a guest's is held too, and neither exchanged nor signed out", async () => {
		const guest = networkToken({ network_id: NETWORK_ID, guest_mode: true });
		await storedSignIn({ own: false });
		h.chrome.seedStorage({ by_jwt: guest });
		const api = serveApi({});

		expect(await h.bridge.migrateToOwnSignIn()).toBe("not_needed");

		expect(api.calls).toEqual([]);
		expect(h.chrome.heldToken()).toBe(guest);
		expectNoneStored(h.chrome, guest);
	});
});

describe("after the browser restarted", () => {
	let seed: LiveSessionSeed;

	beforeEach(async () => {
		seed = await ownSignedIn();
		h.chrome.restartBrowser();
	});

	it("is signed in and connected, with no token and no request", async () => {
		expect(await app.request("GET_STATUS")).toMatchObject({
			data: {
				user: { networkId: NETWORK_ID, networkName: "testnet", guestMode: false },
				session: { connected: true, clientId: seed.record.clientId },
			},
		});
		expect(h.chrome.heldToken()).toBeUndefined();
	});

	it("disconnects, and connects again through its hosted proxy", async () => {
		expect((await app.request("DISCONNECT")).ok).toBe(true);
		expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);

		expect(await app.request("CONNECT", {})).toMatchObject({ ok: true, data: { session: { connected: true } } });

		expect(h.chrome.proxyValue()).toMatchObject({ rules: { singleProxy: { host: seed.proxyHostLabel } } });
		expect(h.api.authNetworkClient).not.toHaveBeenCalled();
	});

	it("connects through it also when the server would be asked about it", async () => {
		h.chrome.seedStorage({
			bridge_session: { ...seed.record, replaceOnConnect: true },
			proxy_failed_client_id: seed.record.clientId,
		});
		expect((await app.request("CONNECT", {})).ok).toBe(true);
		expect(h.api.activeProxyClientIds).not.toHaveBeenCalled();
		// the next connect with a token replaces it
		expect(h.chrome.getStored("bridge_session")).toMatchObject({ replaceOnConnect: true });
	});

	for (const connected of [true, false]) {
		it(`another location needs a new sign-in, and the browser stays as it was (${connected ? "connected" : "disconnected"})`, async () => {
			if (!connected) await app.request("DISCONNECT");
			const before = h.chrome.proxyValue();
			h.chrome.resetCalls();

			const res = await app.request("CONNECT", { locationId: "location-1" });

			expect(res).toMatchObject({ ok: false, code: "sign_in_required" });
			// an older ur.io page shows the sentence as it is
			expect(res.error).toBe("Sign in to the extension again, then try once more.");
			expect(h.chrome.proxyValue()).toEqual(before);
			expect(h.chrome.proxySettingsSetCalls).toEqual([]);
			expect(h.chrome.getStored("bridge_session")).toEqual(
				connected ? seed.record : expect.objectContaining({ clientId: seed.record.clientId }),
			);
			expect(h.api.authNetworkClient).not.toHaveBeenCalled();
		});
	}

	it("a page's renewal finds no session, and signs nothing out", async () => {
		expect(await app.request("RENEW_SESSION")).toMatchObject({ ok: true, data: { status: "no_session" } });
		expect(await app.request("REFRESH_JWT", { byJwt: TOKEN_B })).toMatchObject({ data: { status: "no_session" } });
		expect(h.chrome.getStored(NETWORK_KEY)).toBeDefined();
		expect(h.chrome.getStored("bridge_session")).toEqual(seed.record);
	});

	it("keeps ur.io's connect options for its network", async () => {
		expect(await app.request("SET_PERFORMANCE_PROFILE", { performanceProfile: FIXED_IP_WEB })).toMatchObject({
			ok: true,
			data: { stored: true },
		});
	});

	it("the same account's new sign-in keeps the connection, and signs the earlier session out", async () => {
		const api = serveApi(redeemsFor(TOKEN_B));

		expect((await app.request("SETUP", { authCode: "code-1", networkId: NETWORK_ID })).ok).toBe(true);

		expect(h.chrome.heldToken()).toBe(TOKEN_B);
		expect(revokes(api)).toEqual([[SESSION_A, `Bearer ${TOKEN_B}`]]);
		expect(h.chrome.getStored("bridge_session")).toEqual(seed.record);
		expect(h.chrome.proxyValue()).toMatchObject({ rules: { singleProxy: { host: seed.proxyHostLabel } } });
		expect(h.api.removeNetworkClient).not.toHaveBeenCalled();

		// and the location that needed it connects
		expect((await app.request("CONNECT", { locationId: "location-1" })).ok).toBe(true);
		expect(h.api.authNetworkClient.mock.calls[0][1]).toBe(TOKEN_B);
	});

	for (const [who, jwt] of [
		["another network", token(SESSION_B, OTHER_NETWORK_ID, "user-2")],
		["another person of the network", token(SESSION_B, NETWORK_ID, "user-2")],
	]) {
		it(`${who}'s sign-in ends the connection and drops the hosted proxy`, async () => {
			serveApi(redeemsFor(jwt));

			expect(await h.bridge.signInWithCode("code-1")).toEqual({ success: true });

			expect(h.chrome.heldToken()).toBe(jwt);
			expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
			expect(h.chrome.getStored("bridge_session")).toBeUndefined();
			expect(JSON.stringify(h.chrome.getStored("pending_release_clients"))).toContain(String(seed.record.clientId));
		});
	}

	it("another network's sign-in leaves the hosted proxy's release to its own network's next one", async () => {
		await h.bridge.endFromPopup();
		serveApi(redeemsFor(token(SESSION_B, OTHER_NETWORK_ID, "user-2")));
		await h.bridge.signInWithCode("code-1");
		expect((await app.request("CONNECT", {})).ok).toBe(true);
		expect(h.api.removeNetworkClient).not.toHaveBeenCalled();

		serveApi(redeemsFor(TOKEN_B));
		await h.bridge.signInWithCode("code-1");
		expect((await app.request("CONNECT", {})).ok).toBe(true);

		expect(h.api.removeNetworkClient).toHaveBeenCalledWith(seed.record.clientId, TOKEN_B);
		expect(h.chrome.getStored("pending_release_clients")).toBeUndefined();
	});

	it("signs out here at once, and the server's part waits for the network's next sign-in", async () => {
		h.chrome.seedStorage({ selected_connect_location: "{}" });
		await h.bridge.endFromPopup();

		expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
		for (const key of [NETWORK_KEY, OWN_SESSION_KEY, "bridge_session", "proxy_client_id", "selected_connect_location"]) {
			expect(h.chrome.getStored(key), key).toBeUndefined();
		}
		expect(await app.request("GET_USER")).toMatchObject({ data: { user: null } });

		const api = serveApi(redeemsFor(TOKEN_B));
		await h.bridge.signInWithCode("code-1");
		expect(revokes(api)).toEqual([[SESSION_A, `Bearer ${TOKEN_B}`]]);
		// a session is not worth signing out once the server has ended it
		h.chrome.seedStorage({
			[EARLIER_KEY]: [{ networkId: NETWORK_ID, sessionId: SESSION_A, since: Date.now() - 31 * 24 * 60 * 60 * 1000 }],
		});
		expect(await h.bridge.migrateToOwnSignIn()).toBe("not_needed");
		expect(api.callsTo(REVOKE)).toHaveLength(1);
	});
});

it("a sign-out leaves nothing of the sign-in in either storage", async () => {
	await ownSignedIn();
	h.chrome.seedStorage({ selected_connect_location: "{}" });
	const api = serveApi(redeemsFor(TOKEN_B));

	await h.bridge.endFromPopup();

	expect(revokes(api)).toEqual([[SESSION_A, `Bearer ${TOKEN_A}`]]);
	expect([...h.chrome.sessionData]).toEqual([]);
	for (const key of [NETWORK_KEY, OWN_SESSION_KEY, EARLIER_KEY, "bridge_session", "selected_connect_location"]) {
		expect(h.chrome.getStored(key), key).toBeUndefined();
	}
});

it("a pick a ur.io page made is read back like the popup's own", async () => {
	const { storedSelectedLocation } = await import("../../src/utils/selected-location");
	const pick = { connect_location_id: { location_id: "location-1" }, name: "Somewhere" } as unknown as ConnectLocation;
	h.chrome.seedStorage({ selected_connect_location: pick });
	expect(await storedSelectedLocation()).toEqual(pick);
	h.chrome.seedStorage({ selected_connect_location: JSON.stringify(pick) });
	expect(await storedSelectedLocation()).toEqual(pick);
	h.chrome.seedStorage({ selected_connect_location: "not json" });
	expect(await storedSelectedLocation()).toBeUndefined();
});

// chrome.storage.session shows no content script what it holds unless the
// extension opens it to them (setAccessLevel). Nothing here does.
describe("the held token is out of a page's reach", () => {
	it("the background starts and signs in with the area's default access level", async () => {
		vi.resetModules();
		const mock = installChromeMock();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const setAccessLevel = vi.fn(async () => {});
		Object.assign(chrome.storage.session, { setAccessLevel });
		Object.assign(chrome.storage.local, { setAccessLevel });
		await import("../../src/background/index");
		await settle();
		const { storeSignIn } = await import("../../src/utils/network-credential");
		await storeSignIn(TOKEN_A, { own: true });

		expect(mock.heldToken()).toBe(TOKEN_A);
		expect(setAccessLevel).not.toHaveBeenCalled();
	});

	it("no source file sets another access level", () => {
		const src = fileURLToPath(new URL("../../src", import.meta.url));
		const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
		expect(files.length).toBeGreaterThan(50);
		const calls = files.filter((file) =>
			readFileSync(path.join(src, file), "utf8")
				.split("\n")
				.some((line) => line.includes("setAccessLevel") && !line.trimStart().startsWith("//")),
		);
		expect(calls).toEqual([]);
	});
});

// The browser can stop the worker between any two writes. Who is signed in is
// stored before the token is held, so a stop in between leaves a sign-in
// without a token, as after a restart of the browser.
describe("a worker that is stopped while it signs in", () => {
	const TOKEN_OTHER = networkToken({
		network_id: OTHER_NETWORK_ID,
		network_name: "othernet",
		user_id: "user-2",
		session_id: SESSION_B,
	});
	const claims = (jwt: string) =>
		JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;

	// the worker's storage writes from the `writes`-th on never happen, and it
	// waits for them for ever: it is gone
	const stopAfter = (writes: number) => {
		let made = 0;
		const areas = [chrome.storage.local, chrome.storage.session] as unknown as Array<
			Record<"set" | "remove", (value: unknown, callback?: () => void) => unknown>
		>;
		const originals = areas.map((area) => ({ set: area.set, remove: area.remove }));
		areas.forEach((area, i) => {
			for (const write of ["set", "remove"] as const) {
				area[write] = (value, callback) => {
					if (writes <= made) return new Promise(() => {});
					made++;
					return originals[i][write](value, callback);
				};
			}
		});
		// the next worker's writes
		return () => areas.forEach((area, i) => Object.assign(area, originals[i]));
	};

	it("between storing who signed in and holding the token: signed in, without a token", async () => {
		serveApi(redeemsFor(TOKEN_OTHER));
		chrome.storage.session.set = (() => new Promise(() => {})) as typeof chrome.storage.session.set;
		void h.bridge.signInWithCode("code-1");
		await settle();

		vi.resetModules();
		const credential = await import("../../src/utils/network-credential");
		expect(await credential.readSignIn()).toEqual({ signedIn: true, tokenHeld: false });
		expect(await credential.signedInNetwork()).toMatchObject({ networkId: OTHER_NETWORK_ID, userId: "user-2" });
		expect(await credential.networkToken()).toBeNull();
		expectNoneStored(h.chrome, TOKEN_OTHER);
		const next = await import("../../src/bridge/background");
		expect(await next.connectFromPopup(undefined)).toMatchObject({ ok: false, code: "sign_in_required" });
		expect(h.api.authNetworkClient).not.toHaveBeenCalled();
	});

	it("at any write of a change of account: never signed in with the other account's token", async () => {
		const states = new Set<string>();
		let done = false;
		for (let writes = 0; !done; writes++) {
			expect(writes).toBeLessThan(100);
			h = await createBridgeHarness();
			await ownSignedIn();
			serveApi(redeemsFor(TOKEN_OTHER));
			const nextWorker = stopAfter(writes);
			void h.bridge.signInWithCode("code-1").then(() => {
				done = true;
			});
			await settle();
			nextWorker();

			vi.resetModules();
			const credential = await import("../../src/utils/network-credential");
			const [network, held] = [await credential.signedInNetwork(), await credential.networkToken()];
			if (held) {
				expect(network, `stopped at write ${writes}`).toMatchObject({
					networkId: claims(held).network_id,
					userId: claims(held).user_id,
				});
			}
			expectNoneStored(h.chrome, TOKEN_A, TOKEN_OTHER);
			states.add(`${network?.networkId ?? "signed out"}${held ? "" : ", no token"}`);
		}
		// every state in between was met
		expect([...states]).toEqual([
			NETWORK_ID,
			`${NETWORK_ID}, no token`,
			"signed out, no token",
			`${OTHER_NETWORK_ID}, no token`,
			OTHER_NETWORK_ID,
		]);
	});
});
