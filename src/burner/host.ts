// The app or ur on this computer, through the browser's native messaging
// (DESIGN.md §18.8). Each request is JSON-RPC 2.0 and gets one answer.
//
// A request that waits for the person's unlock has a host of its own: ending its
// port takes the prompt back. The others share one, which ends after a short rest,
// so that no program of ours runs beside a browser that asks nothing.

import { burnerAccessGranted } from "./access";

export const BURNER_HOST = "network.ur.ur";

/** No program on this computer answers for this browser, or it isn't allowed to ask. */
export class BurnerHostAbsent extends Error {}

/** The person allowed it, and this context is older than that (Chromium). */
export class BurnerHostStale extends Error {}

/** The host ended before its answer. */
export class BurnerHostEnded extends Error {}

type Waiting = { resolve: (result: unknown) => void; reject: (err: Error) => void };

const REST_MILLIS = 15_000;

class Host {
	private port: chrome.runtime.Port;
	private waiting = new Map<number, Waiting>();
	private nextId = 1;
	private answered = false;
	private onEnd: () => void;
	ended = false;

	constructor(onEnd: () => void) {
		this.onEnd = onEnd;
		this.port = chrome.runtime.connectNative(BURNER_HOST);
		this.port.onMessage.addListener((message: unknown) => this.receive(message));
		this.port.onDisconnect.addListener(() => {
			// read, or Chromium logs it as unchecked
			void chrome.runtime.lastError;
			this.end();
		});
	}

	get idle(): boolean {
		return this.waiting.size === 0;
	}

	ask(method: string, params: unknown): Promise<unknown> {
		if (this.ended) return Promise.reject(new BurnerHostEnded());
		const id = this.nextId;
		this.nextId += 1;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			try {
				this.port.postMessage({ jsonrpc: "2.0", id, method, params });
			} catch {
				this.end();
			}
		});
	}

	close(): void {
		if (this.ended) return;
		this.port.disconnect();
		this.end();
	}

	private receive(message: unknown): void {
		this.answered = true;
		const answer = message as { id?: unknown; result?: unknown; error?: { message?: unknown } } | null;
		const waiting = typeof answer?.id === "number" ? this.waiting.get(answer.id) : undefined;
		if (!answer || !waiting) return;
		this.waiting.delete(answer.id as number);
		if (answer.error) {
			waiting.reject(new Error(String(answer.error.message ?? "refused")));
		} else {
			waiting.resolve(answer.result);
		}
	}

	private end(): void {
		if (this.ended) return;
		this.ended = true;
		// a host that never said a word isn't there, or not for this extension
		const err = this.answered ? new BurnerHostEnded() : new BurnerHostAbsent();
		for (const waiting of this.waiting.values()) waiting.reject(err);
		this.waiting.clear();
		this.onEnd();
	}
}

async function connectable(): Promise<void> {
	if (typeof chrome.runtime.connectNative === "function") return;
	throw (await burnerAccessGranted()) ? new BurnerHostStale() : new BurnerHostAbsent();
}

let shared: Host | null = null;
let rest: ReturnType<typeof setTimeout> | undefined;

/** Asks what is answered at once. */
export async function askHost(method: string, params: unknown): Promise<unknown> {
	await connectable();
	clearTimeout(rest);
	const host: Host = (shared ??= new Host(() => {
		if (shared === host) shared = null;
	}));
	try {
		return await host.ask(method, params);
	} finally {
		if (host.idle && shared === host) {
			clearTimeout(rest);
			rest = setTimeout(() => {
				if (host.idle) host.close();
			}, REST_MILLIS);
		}
	}
}

/** Asks what waits for the person, on a host of its own that ends with signal. */
export async function askHostUnlocking(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
	await connectable();
	if (signal.aborted) throw new BurnerHostEnded();
	const host = new Host(() => {});
	const close = () => host.close();
	signal.addEventListener("abort", close, { once: true });
	try {
		return await host.ask(method, params);
	} finally {
		signal.removeEventListener("abort", close);
		host.close();
	}
}
