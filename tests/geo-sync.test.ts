// The geolocation override's position (utils/geo-sync.ts), as the popup shows it
// and the pages are told it (content/geo-config.ts). Both stop at the same age,
// and both stop when the proxy is taken off, whichever way: nothing exits
// through the provider any more.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, type ChromeMock } from "./chrome-mock";
import { makeJwt, NETWORK_ID } from "./bridge/harness";
import { minuteSchedule } from "./health-schedule";
import { GEO_POSITION_MAX_AGE_MS, geoPositionCounts } from "../src/content/geo-protocol";
import { getGeoSyncPosition, storeProviderLocations } from "../src/utils/geo-sync";

const POSITION = {
	lat: 52.52,
	lon: 13.4,
	accuracy: 5_000,
	precision: "city",
	label: "Berlin, Germany",
};

describe("the location override's position", () => {
	let mock: ChromeMock;

	beforeEach(() => {
		vi.resetModules();
		mock = installChromeMock();
	});

	afterEach(() => {
		vi.doUnmock("../src/bridge/api");
	});

	it("counts until it is too old", () => {
		expect(geoPositionCounts(1_000, 1_000 + GEO_POSITION_MAX_AGE_MS)).toBe(true);
		expect(geoPositionCounts(1_000, 1_001 + GEO_POSITION_MAX_AGE_MS)).toBe(false);
		expect(geoPositionCounts(undefined, 1_000)).toBe(false);
	});

	it("the popup shows none once the pages are told none", async () => {
		const fresh = { ...POSITION, updatedAt: Date.now() - 60_000 };
		mock.seedStorage({ geo_sync_enabled: true, geo_sync_position: fresh });
		expect(await getGeoSyncPosition()).toEqual(fresh);

		mock.seedStorage({
			geo_sync_position: { ...POSITION, updatedAt: Date.now() - GEO_POSITION_MAX_AGE_MS - 60_000 },
		});
		expect(await getGeoSyncPosition()).toBeNull();
	});

	it("the same place reported again after that counts again", async () => {
		mock.seedStorage({
			geo_sync_enabled: true,
			geo_sync_position: { ...POSITION, updatedAt: Date.now() - GEO_POSITION_MAX_AGE_MS - 60_000 },
		});
		await storeProviderLocations([
			{ cityLat: POSITION.lat, cityLon: POSITION.lon, city: "Berlin", country: "Germany", connectedSinceMillis: 1 },
		]);
		expect(await getGeoSyncPosition()).toMatchObject({ lat: POSITION.lat, label: POSITION.label });
	});

	it("goes when the health check takes the proxy off", async () => {
		vi.doMock("../src/bridge/api", () => ({
			authNetworkClient: vi.fn(),
			removeNetworkClient: vi.fn(async () => true),
			activeProxyClientIds: vi.fn(async () => null),
			subscriptionBalance: vi.fn(async () => null),
		}));
		const health = await import("../src/utils/proxy-health");
		mock.setProxyValue({
			mode: "fixed_servers",
			rules: { singleProxy: { scheme: "https", host: "SIGNED1.proxy.example.ur", port: 8443 } },
		});
		mock.seedStorage({
			by_jwt: makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" }),
			proxy_enabled: true,
			proxy_config: { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" },
			geo_sync_enabled: true,
			geo_sync_position: { ...POSITION, updatedAt: Date.now() },
		});
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		await schedule.check();
		await schedule.check();
		// the proxy is still set: its location stands
		expect(mock.getStored("geo_sync_position")).toBeDefined();
		expect(await schedule.check()).toBe("fell_back");
		expect(mock.getStored("geo_sync_position")).toBeUndefined();
		// the toggle is the user's
		expect(mock.getStored("geo_sync_enabled")).toBe(true);
	});

	it("stays while the kill switch keeps the proxy set", async () => {
		vi.doMock("../src/bridge/api", () => ({
			authNetworkClient: vi.fn(),
			removeNetworkClient: vi.fn(async () => true),
			activeProxyClientIds: vi.fn(async () => null),
			subscriptionBalance: vi.fn(async () => null),
		}));
		const health = await import("../src/utils/proxy-health");
		mock.setProxyValue({
			mode: "fixed_servers",
			rules: { singleProxy: { scheme: "https", host: "SIGNED1.proxy.example.ur", port: 8443 } },
		});
		mock.seedStorage({
			kill_switch_enabled: true,
			proxy_enabled: true,
			proxy_config: { host: "SIGNED1.proxy.example.ur", port: 8443, scheme: "https" },
			geo_sync_enabled: true,
			geo_sync_position: { ...POSITION, updatedAt: Date.now() },
		});
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});
		const schedule = minuteSchedule(health);
		await schedule.check();
		await schedule.check();
		expect(await schedule.check()).toBe("unreachable");
		expect(mock.getStored("geo_sync_position")).toBeDefined();
	});
});
