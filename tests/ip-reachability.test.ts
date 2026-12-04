// What the popup says about the proxy and the browser's address from its own ip
// check: the warning that the proxy is set and the traffic is not going through
// it (utils/ip-reachability.ts), and the address (utils/ip-info.ts). Both belong
// to the connection they were read on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionStatus } from "../src/utils/connection-manager";
import {
	REACHABLE,
	addressChanged,
	reachabilityAfterIpCheck,
	reachabilityAtStatus,
} from "../src/utils/ip-reachability";

// the warning after ip checks that all answer from outside the network
function failedChecks(count: number, status: ConnectionStatus = "connected", from = REACHABLE) {
	let state = from;
	for (let i = 0; i < count; i++) state = reachabilityAfterIpCheck(state, status, false);
	return state;
}

describe("the popup's unreachable warning", () => {
	it("shows after three checks in a row from outside the network, and goes with the first from inside", () => {
		expect(failedChecks(2).unreachable).toBe(false);
		expect(failedChecks(3).unreachable).toBe(true);
		expect(reachabilityAfterIpCheck(failedChecks(3), "connected", true)).toEqual(REACHABLE);
	});

	// It ended at a disconnect alone, so it stayed up over a proxy the health
	// check had taken off, a new connect, and another extension's proxy, until a
	// check answered.
	it("ends once the proxy is not active, however that came", () => {
		const ended: ConnectionStatus[] = ["loading", "idle", "connecting", "out_of_balance", "blocked", "error"];
		for (const status of ended) {
			expect(reachabilityAtStatus(failedChecks(3), status), status).toEqual(REACHABLE);
		}
		// a proxy that does not answer is still set
		expect(reachabilityAtStatus(failedChecks(3), "degraded").unreachable).toBe(true);
		expect(reachabilityAtStatus(failedChecks(3), "connected").unreachable).toBe(true);
	});

	it("counts each connection's checks apart", () => {
		// two on one location, then a connect at another
		const connecting = reachabilityAtStatus(failedChecks(2), "connecting");
		const connected = reachabilityAtStatus(connecting, "connected");
		expect(failedChecks(1, "connected", connected).unreachable).toBe(false);
		expect(failedChecks(3, "connected", connected).unreachable).toBe(true);
	});

	it("counts nothing while the proxy is not active", () => {
		expect(failedChecks(5, "idle")).toEqual(REACHABLE);
		expect(failedChecks(5, "error")).toEqual(REACHABLE);
	});
});

describe("the browser's address", () => {
	it("is another one once the proxy came, went or was replaced", () => {
		const changes: [ConnectionStatus, ConnectionStatus][] = [
			["connected", "idle"],
			["degraded", "idle"],
			["out_of_balance", "idle"],
			// the health check took the proxy off
			["connected", "error"],
			["connected", "blocked"],
			["blocked", "connected"],
			// a connect ended, at the same location or another
			["connecting", "connected"],
			["connecting", "degraded"],
			["connecting", "error"],
		];
		for (const [from, to] of changes) expect(addressChanged(from, to), `${from} to ${to}`).toBe(true);
	});

	it("is the same one otherwise", () => {
		const same: [ConnectionStatus, ConnectionStatus][] = [
			// the same proxy, answering again or not
			["connected", "degraded"],
			["degraded", "connected"],
			["out_of_balance", "connected"],
			["connected", "connected"],
			["error", "idle"],
			// the popup opened: its first read is of this connection
			["loading", "connected"],
			["loading", "idle"],
			["loading", "connecting"],
			// not known yet
			["connected", "connecting"],
			["idle", "connecting"],
		];
		for (const [from, to] of same) expect(addressChanged(from, to), `${from} to ${to}`).toBe(false);
	});
});

describe("the popup's address", () => {
	let reads: number;
	let fetchIpInfo: typeof import("../src/utils/ip-info").fetchIpInfo;

	beforeEach(async () => {
		vi.resetModules();
		reads = 0;
		vi.doMock("@urnetwork/sdk/client", () => ({
			createURNetworkApiClient: () => ({
				myIpInfo: async () => {
					reads++;
					return { info: { ip: `192.0.2.${reads}` }, connected_to_network: reads === 1 };
				},
			}),
		}));
		vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 4, 12, 0, 0) });
		({ fetchIpInfo } = await import("../src/utils/ip-info"));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.doUnmock("@urnetwork/sdk/client");
	});

	it("is read once for reads a moment apart", async () => {
		expect((await fetchIpInfo()).ip).toBe("192.0.2.1");
		vi.setSystemTime(Date.now() + 200);
		expect((await fetchIpInfo()).ip).toBe("192.0.2.1");
		vi.setSystemTime(Date.now() + 400);
		expect((await fetchIpInfo()).ip).toBe("192.0.2.2");
	});

	// A disconnect right after a poll showed the provider's address, and the green
	// dot, until the next poll.
	it("is read again after the proxy changed, however soon", async () => {
		expect((await fetchIpInfo()).connectedToNetwork).toBe(true);
		vi.setSystemTime(Date.now() + 100);
		const info = await fetchIpInfo(true);
		expect(info.ip).toBe("192.0.2.2");
		expect(info.connectedToNetwork).toBe(false);
	});

	it("is read again after the clock was set back", async () => {
		await fetchIpInfo();
		vi.setSystemTime(Date.now() - 60 * 60 * 1000);
		expect((await fetchIpInfo()).ip).toBe("192.0.2.2");
	});
});
