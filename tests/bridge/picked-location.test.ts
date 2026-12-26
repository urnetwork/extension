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
import { createBridgeHarness, makeJwt, NETWORK_ID, type BridgeHarness } from "./harness";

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
		h.chrome.seedStorage({ by_jwt: makeJwt({ network_id: NETWORK_ID }) });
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

	it("a client an earlier version made for a place is kept", async () => {
		const place = { connect_location_id: { location_id: "location-1" } } as ConnectLocation;
		await h.bridge.connectFromPopup(place);
		await h.bridge.disconnectFromPopup();
		savedByAnEarlierVersion();

		expect((await h.bridge.connectFromPopup(place)).ok).toBe(true);
		expect(askedFor()).toEqual([{ location_id: "location-1" }]);
	});
});
