// After a failed connect, the popup tries again by itself when the network
// changes (owner, 2026-12-04), as the apps' connect screens do. The apps take
// the rule from the sdk (connect_view_controller_network_retry.go); the
// extension's connect is its own (the background's hosted proxy), so the rule
// is written out here with the same numbers.
//
// While the connect has failed and the popup shows Retry, a network change
// schedules one retry: the same connect Retry makes. A change is the browser
// going offline or back online, or the connection it reports changing (its
// type or its estimated speed). The retry waits until the network has been
// quiet for 2 s, and no longer than 10 s after the first change. While the
// browser says it is offline, the retry does not run; the network coming back
// is a change of its own and schedules it again.
//
// A network that keeps flapping must not cause a storm of connects. Retries
// are at least 10 s apart, and the gap doubles after each one, up to 5
// minutes. The user's own connect or a connect that succeeds starts the count
// over.
//
// Not safe for concurrent use: the popup drives one at a time.

export interface NetworkRetrySettings {
	// how long the network must be quiet before the retry runs
	settleMs: number;
	// the longest the retry waits for quiet, from the first change
	maxSettleMs: number;
	// the gap after the first automatic retry, doubled after each one after it
	minIntervalMs: number;
	// the longest gap
	maxIntervalMs: number;
}

export function defaultNetworkRetrySettings(): NetworkRetrySettings {
	return {
		// a network switch reports a burst of changes within a second or two
		settleMs: 2_000,
		// a network that keeps changing waits no longer than this
		maxSettleMs: 10_000,
		// at most one automatic retry per 10 s
		minIntervalMs: 10_000,
		// after repeated failures at most one per 5 minutes: 12 an hour
		maxIntervalMs: 5 * 60_000,
	};
}

// The time and the timer the retry waits on: the browser's, except in tests.
export interface NetworkRetryClock {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

const browserClock: NetworkRetryClock = {
	now: () => Date.now(),
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface NetworkRetryOptions {
	// connects again, as Retry does
	retry: () => void;
	// the connect has failed and the popup shows Retry
	failed: () => boolean;
	// the browser says it has a network (navigator.onLine)
	online: () => boolean;
	settings?: NetworkRetrySettings;
	clock?: NetworkRetryClock;
}

export class NetworkRetry {
	private readonly options: NetworkRetryOptions;
	private readonly settings: NetworkRetrySettings;
	private readonly clock: NetworkRetryClock;
	private timer: unknown = null;
	// the first and the last change of the retry waiting to run, null when none waits
	private firstChangeAt: number | null = null;
	private changeAt = 0;
	// the automatic retries since the user's own connect or a success
	private retryCount = 0;
	private retryAt = 0;
	private destroyed = false;

	constructor(options: NetworkRetryOptions) {
		this.options = options;
		this.settings = options.settings ?? defaultNetworkRetrySettings();
		this.clock = options.clock ?? browserClock;
	}

	// A network change. While the connect has failed it schedules the retry,
	// or moves the one scheduled to the settle time from now.
	changed(): void {
		if (this.destroyed || !this.options.failed()) return;
		const now = this.clock.now();
		if (this.firstChangeAt === null) this.firstChangeAt = now;
		this.changeAt = now;
		this.schedule(now);
	}

	// The user's own connect, or a connect that succeeded: the count starts
	// over, and a retry waiting to run is dropped.
	reset(): void {
		this.cancel();
		this.retryCount = 0;
		this.retryAt = 0;
	}

	// The connect is no longer failed: a retry waiting to run is dropped, and
	// the count stays.
	cancel(): void {
		this.stopTimer();
		this.firstChangeAt = null;
	}

	destroy(): void {
		this.destroyed = true;
		this.cancel();
	}

	// The gap after the last automatic retry: the minimum after the first,
	// then twice the gap before it, up to the maximum.
	interval(): number {
		let interval = this.settings.minIntervalMs;
		for (let i = 1; i < this.retryCount && interval < this.settings.maxIntervalMs; i++) {
			interval *= 2;
		}
		return Math.min(interval, this.settings.maxIntervalMs);
	}

	private dueAt(): number {
		let dueAt = Math.min(
			this.changeAt + this.settings.settleMs,
			(this.firstChangeAt ?? this.changeAt) + this.settings.maxSettleMs,
		);
		if (0 < this.retryCount) dueAt = Math.max(dueAt, this.retryAt + this.interval());
		return dueAt;
	}

	private schedule(now: number): void {
		this.stopTimer();
		this.timer = this.clock.setTimeout(() => this.due(), Math.max(this.dueAt() - now, 0));
	}

	private stopTimer(): void {
		if (this.timer !== null) {
			this.clock.clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private due(): void {
		this.timer = null;
		if (this.destroyed || this.firstChangeAt === null) return;
		const now = this.clock.now();
		if (now < this.dueAt()) {
			// a timer that fired early
			this.schedule(now);
			return;
		}
		this.firstChangeAt = null;
		if (!this.options.failed()) return;
		// with no network the retry waits; the network coming back schedules it
		if (!this.options.online()) return;
		this.retryCount += 1;
		this.retryAt = now;
		this.options.retry();
	}
}
