// Where the browser goes for the location that was picked, and what the popup
// shows of it, through the background's real connects.
//
// A device picked in the popup's list (a search for its client id) was left
// out of the request until 2026-12-25: the popup showed the device's name and
// kept looking for providers, and no page loaded until another location was
// picked. The client such a connect made was saved for the device, so the
// next connect there would apply it again.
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

	it("a client an earlier version made for a place is kept", async () => {
		const place = { connect_location_id: { location_id: "location-1" } } as ConnectLocation;
		await h.bridge.connectFromPopup(place);
		await h.bridge.disconnectFromPopup();
		savedByAnEarlierVersion();

		expect((await h.bridge.connectFromPopup(place)).ok).toBe(true);
		expect(askedFor()).toEqual([{ location_id: "location-1" }]);
	});
});
