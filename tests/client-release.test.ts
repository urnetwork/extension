// The release list (src/utils/client-release.ts): every hosted proxy client the
// extension stops using stays written down until a remove-client call for it
// succeeds, since a client that is not removed stays active on the server,
// counting against the network's proxy cap. Before, a failed release dropped
// the client.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, type ChromeMock } from "./chrome-mock";
import {
	addPendingReleaseClients,
	pendingReleaseClientIds,
	releaseClients,
	removePendingReleaseClients,
} from "../src/utils/client-release";

// synthetic network ids
const NETWORK_A = "0a0a0a0a-0000-4000-8000-0000000000aa";
const NETWORK_B = "0b0b0b0b-0000-4000-8000-0000000000bb";

describe("client release list", () => {
	let browser: ChromeMock;

	beforeEach(() => {
		browser = installChromeMock();
	});

	it("a failed release stays pending and a later pass releases it", async () => {
		const failing = vi.fn(async () => false);
		await releaseClients(["client-a"], [], NETWORK_A, failing);

		expect(failing).toHaveBeenCalledWith("client-a");
		expect(await pendingReleaseClientIds()).toEqual(["client-a"]);

		const release = vi.fn(async () => true);
		await releaseClients([], [], NETWORK_A, release);

		expect(release).toHaveBeenCalledWith("client-a");
		expect(await pendingReleaseClientIds()).toEqual([]);
		expect(browser.getStored("pending_release_clients")).toBeUndefined();
	});

	it("a rejected release counts as failed", async () => {
		await releaseClients(["client-a"], [], NETWORK_A, async () => {
			throw new Error("offline");
		});

		expect(await pendingReleaseClientIds()).toEqual(["client-a"]);
	});

	it("never releases a live client, and drops it from the list", async () => {
		await addPendingReleaseClients(["client-live", "client-old"], NETWORK_A);
		const release = vi.fn(async () => true);

		await releaseClients([], ["client-live"], NETWORK_A, release);

		expect(release.mock.calls).toEqual([["client-old"]]);
		expect(await pendingReleaseClientIds()).toEqual([]);
	});

	it("a client taken off the list as applied is not released", async () => {
		await addPendingReleaseClients(["client-new"], NETWORK_A);
		await removePendingReleaseClients(["client-new"]);
		const release = vi.fn(async () => true);

		await releaseClients([], [], NETWORK_A, release);

		expect(release).not.toHaveBeenCalled();
	});

	it("stops retrying after maxAttempts passes", async () => {
		const failing = vi.fn(async () => false);
		for (let i = 0; i < 3; i++) {
			await releaseClients(i === 0 ? ["client-a"] : [], [], NETWORK_A, failing, { maxAttempts: 3 });
		}

		expect(failing).toHaveBeenCalledTimes(3);
		expect(await pendingReleaseClientIds()).toEqual([]);
	});

	// the server answers another network's client as one that is gone, which
	// would take it off the list
	it("a client waits for a pass of its own network, with no attempt counted", async () => {
		await addPendingReleaseClients(["client-a"], NETWORK_A);
		const release = vi.fn(async () => true);
		for (let i = 0; i < 3; i++) {
			await releaseClients(["client-b"], [], NETWORK_B, release, { maxAttempts: 1 });
		}

		expect(release.mock.calls).toEqual([["client-b"], ["client-b"], ["client-b"]]);
		expect(browser.getStored("pending_release_clients")).toContain('"attempts":0');
		expect(await pendingReleaseClientIds()).toEqual(["client-a"]);

		await releaseClients([], [], NETWORK_A, release);
		expect(release).toHaveBeenLastCalledWith("client-a");
		expect(await pendingReleaseClientIds()).toEqual([]);
	});

	it("a client that waits is dropped once the server's idle reap has it", async () => {
		await addPendingReleaseClients(["client-a"], NETWORK_A);
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
		try {
			expect(await pendingReleaseClientIds()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("an older version's entry, with no network, is tried by any pass", async () => {
		browser.seedStorage({ pending_release_clients: JSON.stringify([{ clientId: "client-a", attempts: 1 }]) });
		const release = vi.fn(async () => true);

		await releaseClients([], [], NETWORK_B, release);

		expect(release.mock.calls).toEqual([["client-a"]]);
		expect(await pendingReleaseClientIds()).toEqual([]);
	});
});
