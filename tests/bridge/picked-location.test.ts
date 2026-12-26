// Where the browser goes for the location that was picked, and what the popup
// shows of it, through the background's real connects.
//
// A device picked in the popup's list (a search for its client id) was left
// out of the request until 2026-12-25: the popup showed the device's name and
// kept looking for providers, and no page loaded until another location was
// picked. The client such a connect made was saved for the device, so the
// next connect there would apply it again.
//
// And a location that ur.io connected while the browser was not connected
// reached the popup only from 2026-12-25 on: it showed the location from before,
// and its Connect went there.
import { beforeEach, describe, expect, it } from "vitest";
import type { ConnectLocation } from "../../src/utils/sdk-types";
import { SYSTEM_PROXY } from "../chrome-mock";
import { networkToken, serveApi } from "./fake-api";
import { createBridgeHarness, makeJwt, NETWORK_ID, OTHER_NETWORK_ID, type BridgeHarness } from "./harness";

const DEVICE = { name: "Synthetic device", connect_location_id: { client_id: "device-1" } } as ConnectLocation;

// the n-th client the server makes
const provisioned = (n: number) => ({
	by_client_jwt: makeJwt({ client_id: `client-${n}` }),
	proxy_config_result: {
		auth_token: `SIGNED${n}`,
		instance_id: `instance-${n}`,
		proxy_host: "proxy.example.ur",
		https_proxy_port: 8443,
		api_base_url: "https://api.proxy.example.ur:8444",
	},
});

describe("the picked location", () => {
	let h: BridgeHarness;

	beforeEach(async () => {
		h = await createBridgeHarness();
		h.chrome.seedSignIn(makeJwt({ network_id: NETWORK_ID }));
		let next = 1;
		h.api.authNetworkClient.mockImplementation(async () => provisioned(next++));
	});

	// the locations the server was asked for, as they go over the wire
	const askedFor = () =>
		h.api.authNetworkClient.mock.calls.map(
			([args]) => JSON.parse(JSON.stringify(args)).proxy_config.initial_device_state.location.connect_location_id,
		);

	const savedByAnEarlierVersion = () => {
		const record = { ...(h.chrome.getStored("bridge_session") as Record<string, unknown>) };
		delete record.deviceSent;
		h.chrome.seedStorage({ bridge_session: record });
	};

	it("a connect at a device asks for that device", async () => {
		expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
		expect(askedFor()).toEqual([{ client_id: "device-1" }]);
	});

	it("a connect again at the device keeps the client", async () => {
		await h.bridge.connectFromPopup(DEVICE);
		await h.bridge.disconnectFromPopup();
		expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
		expect(askedFor()).toEqual([{ client_id: "device-1" }]);
	});

	it("a client an earlier version made without the device is replaced", async () => {
		await h.bridge.connectFromPopup(DEVICE);
		await h.bridge.disconnectFromPopup();
		savedByAnEarlierVersion();

		expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
		expect(askedFor()).toEqual([{ client_id: "device-1" }, { client_id: "device-1" }]);
		expect(h.chrome.getStored("bridge_session")).toMatchObject({ clientId: "client-2" });
	});

	// what the popup shows, and connects at
	const stored = async () => (await import("../../src/utils/selected-location")).storedSelectedLocation();
	const PARIS = { name: "Paris", connect_location_id: { location_id: "paris" } } as ConnectLocation;
	const LYON = { name: "Lyon", country_code: "fr", connect_location_id: { location_id: "lyon" } } as ConnectLocation;
	const inPopup = (location: ConnectLocation) =>
		h.chrome.seedStorage({ selected_connect_location: JSON.stringify(location) });

	it("the popup shows a location ur.io connected", async () => {
		inPopup(LYON);
		const app = h.connect();
		expect((await app.request("SET_LOCATION", { locationId: "paris", name: "Paris" })).ok).toBe(true);
		expect(await stored()).toEqual(PARIS);
		// an open popup hears of it
		const told = (h.chrome.runtimeMessages as Array<{ type?: string }>).filter((m) => m.type === "LOCATION_UPDATED");
		expect(told).toEqual([{ type: "LOCATION_UPDATED", locationId: "paris", name: "Paris" }]);
	});

	it("the popup shows best available once ur.io connected there", async () => {
		inPopup(LYON);
		expect((await h.connect().request("CONNECT")).ok).toBe(true);
		expect(await stored()).toBe(undefined);
	});

	it("the popup keeps the name of the place ur.io connected", async () => {
		inPopup(LYON);
		expect((await h.connect().request("CONNECT", { locationId: "lyon" })).ok).toBe(true);
		expect(await stored()).toEqual(LYON);
	});

	it("the popup keeps its location when ur.io could not connect", async () => {
		inPopup(LYON);
		h.api.authNetworkClient.mockImplementation(async () => ({
			proxy_config_result: null,
			error: { message: "synthetic: refused" },
		}));
		expect((await h.connect().request("SET_LOCATION", { locationId: "paris", name: "Paris" })).ok).toBe(false);
		expect(await stored()).toEqual(LYON);
	});

	it("a location picked in the popup while ur.io connects stays", async () => {
		const nice = { name: "Nice", connect_location_id: { location_id: "nice" } } as ConnectLocation;
		inPopup(LYON);
		h.api.authNetworkClient.mockImplementation(async () => {
			inPopup(nice);
			return provisioned(9);
		});
		expect((await h.connect().request("SET_LOCATION", { locationId: "paris", name: "Paris" })).ok).toBe(true);
		expect(await stored()).toEqual(nice);
	});

	// ur.io keeps a device or a collection that was handed to it, and connects
	// there with the id it was given
	for (const [what, location] of [
		["device", DEVICE],
		["collection", { name: "Synthetic collection", connect_location_id: { location_group_id: "group-1" } } as ConnectLocation],
	] as Array<[string, ConnectLocation]>) {
		const id = JSON.stringify(location.connect_location_id);

		it(`ur.io connects at a ${what} by the id it was handed`, async () => {
			inPopup(LYON);
			expect((await h.connect().request("CONNECT", { locationId: id })).ok).toBe(true);
			expect(askedFor()).toEqual([location.connect_location_id]);
			expect(await stored()).toEqual({ connect_location_id: location.connect_location_id });
		});

		it(`the popup shows the ${what} ur.io moved to`, async () => {
			inPopup(LYON);
			const app = h.connect();
			expect((await app.request("CONNECT", { locationId: "lyon" })).ok).toBe(true);
			expect((await app.request("SET_LOCATION", { locationId: id, name: location.name })).ok).toBe(true);
			expect(await stored()).toEqual(location);
			expect(askedFor()).toHaveLength(1);
		});
	}

	it("a client ur.io moved to a device is replaced by one made for it at the next connect", async () => {
		await h.bridge.connectFromPopup({ connect_location_id: { client_id: "device-0" } } as ConnectLocation);
		h.connect();
		const id = JSON.stringify(DEVICE.connect_location_id);
		expect(await h.bridge.handleExtensionLocationChange(id, DEVICE.name)).toEqual({ delegated: true });
		await h.bridge.disconnectFromPopup();

		expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
		expect(askedFor()).toEqual([{ client_id: "device-0" }, { client_id: "device-1" }]);
		expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
		expect(askedFor()).toHaveLength(2);
	});

	it("ur.io's connect with an id that names no location changes nothing", async () => {
		inPopup(LYON);
		expect((await h.connect().request("CONNECT", { locationId: '{"other":"a"}' })).ok).toBe(false);
		expect(askedFor()).toEqual([]);
		expect(await stored()).toEqual(LYON);
	});

	it("a client an earlier version made for a place is kept", async () => {
		const place = { connect_location_id: { location_id: "location-1" } } as ConnectLocation;
		await h.bridge.connectFromPopup(place);
		await h.bridge.disconnectFromPopup();
		savedByAnEarlierVersion();

		expect((await h.bridge.connectFromPopup(place)).ok).toBe(true);
		expect(askedFor()).toEqual([{ location_id: "location-1" }]);
	});

	// The browser restarted since the sign-in, so no token is at hand
	// (src/utils/network-credential.ts): only the saved client connects, where it
	// is, and a pick that needs another one waits for the sign-in.
	describe("without the token at hand", () => {
		const SIGN_IN_REQUIRED = { ok: false, code: "sign_in_required" };
		const SESSION_A = "0a0a0a0a-0000-4000-8000-00000000000a";
		const SESSION_B = "0b0b0b0b-0000-4000-8000-00000000000b";
		const token = (sessionId: string, networkId = NETWORK_ID, userId = "user-1") =>
			networkToken({ network_id: networkId, network_name: "testnet", user_id: userId, session_id: sessionId });
		const TOKEN_A = token(SESSION_A);
		const TOKEN_B = token(SESSION_B);
		const TOKEN_OTHER = token(SESSION_B, OTHER_NETWORK_ID, "user-2");

		const signIn = async (jwt: string) => {
			serveApi({
				"POST /auth/code-login": () => ({ json: { by_jwt: jwt } }),
				"POST /network/revoke-session": () => ({ json: { operation_id: "op", status: "revoked", state: "enforced" } }),
			});
			expect(await h.bridge.signInWithCode("code-1")).toEqual({ success: true });
		};
		// the tokens the clients were asked for with
		const askedWith = () => h.api.authNetworkClient.mock.calls.map(([, jwt]) => jwt);
		const browserAt = (n: number) => ({ rules: { singleProxy: { host: `SIGNED${n}.proxy.example.ur` } } });
		// connected at `location`, and the browser restarted since
		const connectedBeforeRestart = async (location?: ConnectLocation) => {
			expect((await h.bridge.connectFromPopup(location)).ok).toBe(true);
			h.chrome.restartBrowser();
		};

		beforeEach(() => h.chrome.seedSignIn(TOKEN_A));

		it("a device picked before signing in again is where the next connect goes, with the new token", async () => {
			await connectedBeforeRestart(LYON);
			await h.bridge.disconnectFromPopup();
			inPopup(DEVICE);

			expect(await h.bridge.connectFromPopup(await stored())).toMatchObject(SIGN_IN_REQUIRED);
			expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
			expect(askedFor()).toHaveLength(1);

			await signIn(TOKEN_B);
			// signing in connects nothing by itself, and keeps the pick
			expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
			expect(await stored()).toEqual(DEVICE);
			expect((await h.bridge.connectFromPopup(await stored())).ok).toBe(true);
			expect(askedFor()[1]).toEqual({ client_id: "device-1" });
			expect(askedWith()).toEqual([TOKEN_A, TOKEN_B]);
			expect(h.chrome.proxyValue()).toMatchObject(browserAt(2));
		});

		it("another account that signs in after the pick never gets the earlier account's client", async () => {
			await connectedBeforeRestart(DEVICE);
			inPopup(DEVICE);

			await signIn(TOKEN_OTHER);
			expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);
			expect((await h.bridge.connectFromPopup(await stored())).ok).toBe(true);
			expect(askedWith()).toEqual([TOKEN_A, TOKEN_OTHER]);
			expect(h.chrome.proxyValue()).toMatchObject(browserAt(2));
		});

		it("a client at a picked device is released with its own network's token only", async () => {
			await connectedBeforeRestart(DEVICE);
			await h.bridge.endFromPopup();

			await signIn(TOKEN_OTHER);
			expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
			expect((await h.bridge.connectFromPopup(PARIS)).ok).toBe(true);
			// the other network's own client goes, and the earlier one waits
			expect(h.api.removeNetworkClient.mock.calls).toEqual([["client-2", TOKEN_OTHER]]);
			expect(h.chrome.getStored("pending_release_clients")).toContain("client-1");

			await signIn(TOKEN_B);
			expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
			expect(h.api.removeNetworkClient).toHaveBeenCalledWith("client-1", TOKEN_B);
			expect(h.api.removeNetworkClient).not.toHaveBeenCalledWith("client-1", TOKEN_OTHER);
			expect(h.chrome.getStored("pending_release_clients")).toBeUndefined();
		});

		it("the device the browser was connected at connects again", async () => {
			await connectedBeforeRestart(DEVICE);
			await h.bridge.disconnectFromPopup();
			expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
			expect(h.chrome.proxyValue()).toMatchObject(browserAt(1));
			expect(askedFor()).toHaveLength(1);
		});

		for (const [what, pick] of [
			["another device", { name: "Other device", connect_location_id: { client_id: "device-2" } }],
			["a collection", { name: "Synthetic collection", connect_location_id: { location_group_id: "group-1" } }],
			["a place", PARIS],
			["best available", undefined],
		] as Array<[string, ConnectLocation | undefined]>) {
			it(`${what} picked after the restart waits for the sign-in, and the browser stays at its device`, async () => {
				await connectedBeforeRestart(DEVICE);
				const record = h.chrome.getStored("bridge_session");

				expect(await h.bridge.connectFromPopup(pick)).toMatchObject(SIGN_IN_REQUIRED);
				expect(h.chrome.proxyValue()).toMatchObject(browserAt(1));
				expect(h.chrome.getStored("bridge_session")).toEqual(record);

				await signIn(TOKEN_B);
				expect(h.chrome.proxyValue()).toMatchObject(browserAt(1));
				expect((await h.bridge.connectFromPopup(pick)).ok).toBe(true);
				expect(askedFor()[1]).toEqual(pick?.connect_location_id ?? { best_available: true });
				expect(askedWith()[1]).toBe(TOKEN_B);
			});
		}

		// it carries nothing, so the browser would wait at it for ever
		it("a client an earlier version made without the device is not applied, and is replaced after the sign-in", async () => {
			await connectedBeforeRestart(DEVICE);
			await h.bridge.disconnectFromPopup();
			savedByAnEarlierVersion();

			expect(await h.bridge.connectFromPopup(DEVICE)).toMatchObject(SIGN_IN_REQUIRED);
			expect(h.chrome.proxyValue()).toEqual(SYSTEM_PROXY);

			await signIn(TOKEN_B);
			expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
			expect(askedFor()).toEqual([{ client_id: "device-1" }, { client_id: "device-1" }]);
			expect(h.chrome.proxyValue()).toMatchObject(browserAt(2));
		});

		it("a client at a device that is to be replaced connects until the sign-in, and is replaced there after it", async () => {
			await connectedBeforeRestart(DEVICE);
			const record = h.chrome.getStored("bridge_session") as Record<string, unknown>;
			h.chrome.seedStorage({ bridge_session: { ...record, replaceOnConnect: true } });

			expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
			expect(h.chrome.proxyValue()).toMatchObject(browserAt(1));

			await signIn(TOKEN_B);
			expect((await h.bridge.connectFromPopup(DEVICE)).ok).toBe(true);
			expect(askedFor()[1]).toEqual({ client_id: "device-1" });
			expect(h.chrome.proxyValue()).toMatchObject(browserAt(2));
		});

		it("the popup keeps its location when ur.io's connect waits for the sign-in", async () => {
			await connectedBeforeRestart(LYON);
			await h.bridge.disconnectFromPopup();
			inPopup(DEVICE);
			expect(await h.connect().request("SET_LOCATION", { locationId: "paris", name: "Paris" })).toMatchObject(
				SIGN_IN_REQUIRED,
			);
			expect(await stored()).toEqual(DEVICE);
		});

		it("the popup shows where ur.io connected the saved client, not a pick that never connected", async () => {
			await connectedBeforeRestart(LYON);
			await h.bridge.disconnectFromPopup();
			inPopup(DEVICE);
			const app = h.connect();
			expect((await app.request("SET_LOCATION", { locationId: "lyon", name: "Lyon" })).ok).toBe(true);
			expect(await stored()).toMatchObject({ name: "Lyon", connect_location_id: { location_id: "lyon" } });
			expect(h.chrome.proxyValue()).toMatchObject(browserAt(1));
		});
	});
});
