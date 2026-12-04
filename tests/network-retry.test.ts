// The popup's retry of a failed connect when the network changes
// (utils/network-retry.ts): one retry 2 s after the last change, never while
// not failed or offline, no later than 10 s after the first change, and a gap
// between retries that starts at 10 s and doubles up to 5 minutes, which the
// user's own connect or a success starts over. The clock is the test's: time
// moves only when a test moves it.
import { describe, expect, it } from "vitest";
import { NetworkRetry, type NetworkRetryClock } from "@/utils/network-retry";

class ManualClock implements NetworkRetryClock {
	time = 0;
	private timers = new Map<number, { at: number; callback: () => void }>();
	private nextId = 1;

	now(): number {
		return this.time;
	}

	setTimeout(callback: () => void, ms: number): unknown {
		const id = this.nextId++;
		this.timers.set(id, { at: this.time + ms, callback });
		return id;
	}

	clearTimeout(handle: unknown): void {
		this.timers.delete(handle as number);
	}

	// moves the time forward, running each timer that comes due on the way
	advance(ms: number): void {
		const end = this.time + ms;
		for (;;) {
			let next: [number, { at: number; callback: () => void }] | null = null;
			for (const entry of this.timers) {
				if (entry[1].at <= end && (next === null || entry[1].at < next[1].at)) next = entry;
			}
			if (next === null) break;
			this.timers.delete(next[0]);
			this.time = Math.max(this.time, next[1].at);
			next[1].callback();
		}
		this.time = end;
	}

	get armed(): number {
		return this.timers.size;
	}
}

function setup() {
	const clock = new ManualClock();
	const state = { failed: true, online: true, retries: 0 };
	const networkRetry = new NetworkRetry({
		retry: () => {
			state.retries += 1;
		},
		failed: () => state.failed,
		online: () => state.online,
		clock,
	});
	// moves the clock and returns how many retries ran on the way
	const retriesIn = (ms: number) => {
		const before = state.retries;
		clock.advance(ms);
		return state.retries - before;
	};
	return { clock, state, networkRetry, retriesIn };
}

describe("network retry", () => {
	it("retries a failed connect 2 s after the network comes back", () => {
		const { state, networkRetry, retriesIn } = setup();
		state.online = false;
		networkRetry.changed();
		expect(retriesIn(60_000)).toBe(0);
		state.online = true;
		networkRetry.changed();
		expect(retriesIn(1_999)).toBe(0);
		expect(retriesIn(1)).toBe(1);
		expect(retriesIn(3_600_000)).toBe(0);
	});

	it("waits for a burst of changes to settle, but no longer than 10 s", () => {
		const { networkRetry, retriesIn } = setup();
		networkRetry.changed();
		expect(retriesIn(1_500)).toBe(0);
		networkRetry.changed();
		expect(retriesIn(1_999)).toBe(0);
		expect(retriesIn(1)).toBe(1);

		// a change every second: the retry still runs 10 s after the first
		networkRetry.reset();
		for (let i = 0; i < 9; i++) {
			networkRetry.changed();
			expect(retriesIn(1_000)).toBe(0);
		}
		networkRetry.changed();
		expect(retriesIn(999)).toBe(0);
		expect(retriesIn(1)).toBe(1);
	});

	it("does nothing unless the connect has failed", () => {
		const { clock, state, networkRetry, retriesIn } = setup();
		state.failed = false;
		networkRetry.changed();
		expect(clock.armed).toBe(0);
		expect(retriesIn(60_000)).toBe(0);

		// failed, a change, then a connect in progress before the retry ran
		state.failed = true;
		networkRetry.changed();
		state.failed = false;
		networkRetry.cancel();
		expect(retriesIn(60_000)).toBe(0);
	});

	it("backs off from 10 s to 5 minutes, and a success or the user's retry starts over", () => {
		const { networkRetry, retriesIn } = setup();
		for (const gap of [0, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
			networkRetry.changed();
			const due = Math.max(2_000, gap);
			expect(retriesIn(due - 1)).toBe(0);
			expect(retriesIn(1)).toBe(1);
		}
		networkRetry.reset();
		networkRetry.changed();
		expect(retriesIn(2_000)).toBe(1);
	});
});
