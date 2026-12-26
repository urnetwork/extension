// A location picked in the popup while a ur.io tab is open is handed to the
// tab (APPLY_LOCATION) instead of reconnecting. Every tab records it as the
// page's newest location choice, so it carries the time it was made: a tab
// that runs it late (a frozen background tab) must not let it replace a
// choice made after it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectLocation } from "../../src/utils/sdk-types";
import { createBridgeHarness, makeJwt, NETWORK_ID, type BridgeHarness } from "./harness";

describe("popup location delegation", () => {
	let h: BridgeHarness;

	beforeEach(async () => {
		// only Date: the bridge's storage and alarm calls keep real timers
		vi.useFakeTimers({ toFake: ["Date"] });
		h = await createBridgeHarness();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("a delegated pick carries the time the popup made it", async () => {
		await h.seedLiveSession();
		const page = h.connect("https://ur.io/app");

		vi.setSystemTime(1_000);
		await expect(
			h.bridge.handleExtensionLocationChange("synthetic-location-x", "Synthetic X"),
		).resolves.toEqual({ delegated: true });
		vi.setSystemTime(2_000);
		await expect(h.bridge.handleExtensionLocationChange(null)).resolves.toEqual({ delegated: true });

		expect(page.events.filter((event) => event.event === "APPLY_LOCATION")).toEqual([
			{
				dir: "event",
				event: "APPLY_LOCATION",
				payload: { locationId: "synthetic-location-x", name: "Synthetic X", pickedAt: 1_000 },
			},
			{
				dir: "event",
				event: "APPLY_LOCATION",
				payload: { locationId: null, name: null, pickedAt: 2_000 },
			},
		]);
	});

	// Only a session a page can attach a device to is delegated: the popup
	// reconnects any other itself, as it does when no ur.io tab is open.
	it("a popup pick for a multi-IP session is not delegated", async () => {
		h.chrome.seedSignIn(makeJwt({ network_id: NETWORK_ID }));
		h.chrome.setProxyValue({ mode: "pac_script", pacScript: { data: "synthetic" } });
		const page = h.connect("https://ur.io/app");

		await expect(
			h.bridge.handleExtensionLocationChange("synthetic-location-x", "Synthetic X"),
		).resolves.toEqual({ delegated: false });
		expect(page.events.filter((event) => event.event === "APPLY_LOCATION")).toEqual([]);
		expect(h.chrome.storageData.has("selected_connect_location")).toBe(false);
	});

	it("a popup pick for a session without a hosted instance is not delegated", async () => {
		const { record } = await h.seedLiveSession();
		// a record from before the device endpoint was kept: no page can attach
		h.chrome.seedStorage({ bridge_session: { ...record, apiBaseUrl: null } });
		const page = h.connect("https://ur.io/app");

		await expect(
			h.bridge.handleExtensionLocationChange("synthetic-location-x", "Synthetic X"),
		).resolves.toEqual({ delegated: false });
		expect(page.events.filter((event) => event.event === "APPLY_LOCATION")).toEqual([]);
	});

	// A device and a collection have no page location id: they go to the tab as
	// the sdk's composite id, which its reconnect takes where a place's bare id
	// goes.
	describe("a location picked in the popup", () => {
		const DEVICE_ID = '{"client_id":"synthetic-device"}';
		const COLLECTION_ID = '{"location_group_id":"synthetic-collection"}';
		const stored = async () => (await import("../../src/utils/selected-location")).storedSelectedLocation();
		const told = () =>
			(h.chrome.runtimeMessages as Array<{ type?: string }>).filter((message) => message.type === "LOCATION_UPDATED");

		for (const [what, id] of [
			["device", DEVICE_ID],
			["collection", COLLECTION_ID],
			["place", "synthetic-place"],
		]) {
			const place = !id.startsWith("{");
			const picked = {
				name: "Synthetic pick",
				connect_location_id: place ? { location_id: id } : JSON.parse(id),
			} as ConnectLocation;

			it(`a ${what} is handed over with its id, and is what the popup shows`, async () => {
				await h.seedLiveSession();
				const page = h.connect("https://ur.io/app");
				vi.setSystemTime(1_000);

				expect(await h.bridge.handleExtensionLocationChange(id, "Synthetic pick")).toEqual({ delegated: true });

				expect(page.events.filter((event) => event.event === "APPLY_LOCATION")).toEqual([
					{
						dir: "event",
						event: "APPLY_LOCATION",
						payload: { locationId: id, name: "Synthetic pick", pickedAt: 1_000 },
					},
				]);
				expect(await stored()).toEqual(picked);
				expect(told()).toEqual([{ type: "LOCATION_UPDATED", locationId: id, name: "Synthetic pick" }]);
				expect(h.chrome.getStored("bridge_session")).toMatchObject(
					place
						? { locationId: id, locationKey: JSON.stringify({ location_id: id }) }
						: { locationId: null, locationKey: id },
				);
				expect(h.api.authNetworkClient).not.toHaveBeenCalled();
			});

			// a connect there needs the token (connectInternal), so the pick does
			// too: the popup's own connect then asks for the sign-in
			it(`without the token at hand a ${what} is not handed over, and nothing changes`, async () => {
				await h.seedLiveSession();
				h.chrome.restartBrowser();
				const page = h.connect("https://ur.io/app");
				const record = h.chrome.getStored("bridge_session");

				expect(await h.bridge.handleExtensionLocationChange(id, "Synthetic pick")).toEqual({ delegated: false });

				expect(page.events.filter((event) => event.event === "APPLY_LOCATION")).toEqual([]);
				expect(h.chrome.getStored("bridge_session")).toEqual(record);
				expect(told()).toEqual([]);
				expect(await h.bridge.connectFromPopup(picked)).toMatchObject({ ok: false, code: "sign_in_required" });
			});

			it(`a ${what} is not handed over from another network's client`, async () => {
				const { record } = await h.seedLiveSession();
				h.chrome.seedStorage({ bridge_session: { ...record, networkId: "network-2" } });
				const page = h.connect("https://ur.io/app");

				expect(await h.bridge.handleExtensionLocationChange(id, "Synthetic pick")).toEqual({ delegated: false });
				expect(page.events.filter((event) => event.event === "APPLY_LOCATION")).toEqual([]);
			});
		}

		it("an id that names no location is handed to no page", async () => {
			const { record } = await h.seedLiveSession();
			const page = h.connect("https://ur.io/app");
			for (const id of ["{", "{}", '{"client_id":""}', '{"client_id":7}', '{"client_id":"a","location_id":"b"}', '{"other":"a"}']) {
				await expect(h.bridge.handleExtensionLocationChange(id)).rejects.toThrow("Unknown location");
			}
			expect(page.events.filter((event) => event.event === "APPLY_LOCATION")).toEqual([]);
			expect(h.chrome.getStored("bridge_session")).toEqual(record);
		});
	});
});
