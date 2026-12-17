// The geolocation override tells a page the provider's position only through
// the geolocation api, and only with the page's geolocation permission. The
// ISOLATED companion (content/geo-config.ts) hands the config to the MAIN patch
// (content/geo-main.ts) over a private channel, a detached element exchanged
// before any page script runs (content/geo-protocol.ts), never on an event the
// page can hear; the patch asks the browser's own permission first
// (whenPermitted) and leaves Permissions.query alone.
//
// Both scripts run here on one fake page: a document and window that record
// every event dispatched on them (all a page can see), a fake Geolocation whose
// permission and prompt the test sets, and the chrome mock's storage. "Page"
// code runs only after both scripts have started, as in a browser.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installChromeMock, type ChromeMock } from "./chrome-mock";
import {
	GEO_CHANNEL_EVENT,
	GEO_CONFIG_EVENT,
	GEO_REQUEST_EVENT,
	STORAGE_KEY_GEO_ENABLED,
	STORAGE_KEY_GEO_POSITION,
} from "../src/content/geo-protocol";

// synthetic coordinates: the provider's (what the override reports) and the
// device's real fix (what it must never report while active)
const PROVIDER = { lat: 12.5, lon: 45.25, accuracy: 5000 };
const REAL_FIX = { lat: -33.75, lon: 151.125, accuracy: 20 };

type Permission = "granted" | "prompt" | "denied";

// the browser's side of geolocation, as the test sets it
const browser = {
	permission: "prompt" as Permission,
	// what the user answers when prompted
	userAllows: false,
	prompts: 0,
};

class FakeNode extends EventTarget {}

// every event dispatched on the page's document or window: what a page can see
const pageVisible: Event[] = [];

class FakeDocument extends EventTarget {
	createElement(): FakeNode {
		return new FakeNode();
	}
	override dispatchEvent(event: Event): boolean {
		pageVisible.push(event);
		return super.dispatchEvent(event);
	}
}

class FakeWindow extends EventTarget {
	setTimeout = (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms);
	clearTimeout = (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id);
	setInterval = (fn: () => void, ms?: number) => globalThis.setInterval(fn, ms);
	clearInterval = (id: ReturnType<typeof setInterval>) => globalThis.clearInterval(id);
	override dispatchEvent(event: Event): boolean {
		pageVisible.push(event);
		return super.dispatchEvent(event);
	}
	postMessage(message: unknown): void {
		pageVisible.push(new MessageEvent("message", { data: message }));
	}
}

class FakeMouseEvent extends Event {
	relatedTarget: EventTarget | null;
	constructor(type: string, init?: EventInit & { relatedTarget?: EventTarget | null }) {
		super(type, init);
		this.relatedTarget = init?.relatedTarget ?? null;
	}
}

type Fix = { lat: number; lon: number; accuracy: number };
type PositionLike = { coords: { latitude: number; longitude: number; accuracy: number } };
type ErrorLike = { code: number; message: string };

function realPosition(): PositionLike {
	return { coords: { latitude: REAL_FIX.lat, longitude: REAL_FIX.lon, accuracy: REAL_FIX.accuracy } };
}

// the browser decides, prompting the user once when the origin has no answer yet
function decide(): boolean {
	if (browser.permission === "prompt") {
		browser.prompts++;
		browser.permission = browser.userAllows ? "granted" : "denied";
	}
	return browser.permission === "granted";
}

const DENIED: ErrorLike = { code: 1, message: "User denied Geolocation" };

type GeolocationLike = {
	getCurrentPosition(success: (p: PositionLike) => void, failure?: (e: ErrorLike) => void): void;
	watchPosition(success: (p: PositionLike) => void, failure?: (e: ErrorLike) => void): number;
	clearWatch(id: number): void;
};
type PermissionStatusLike = { readonly name: string; readonly state: Permission };
type PermissionsLike = { query(descriptor: { name: string }): Promise<PermissionStatusLike> };

// The page's geolocation and permission classes, new for each page: the patch
// replaces prototype methods, which must not carry over to the next page.
function browserClasses() {
	class FakeGeolocation implements GeolocationLike {
		getCurrentPosition(success: (p: PositionLike) => void, failure?: (e: ErrorLike) => void): void {
			globalThis.setTimeout(() => {
				if (decide()) success(realPosition());
				else failure?.(DENIED);
			}, 0);
		}
		watchPosition(success: (p: PositionLike) => void, failure?: (e: ErrorLike) => void): number {
			this.getCurrentPosition(success, failure);
			return 900;
		}
		clearWatch(): void {}
	}

	class FakePermissionStatus implements PermissionStatusLike {
		#name: string;
		#state: Permission;
		constructor(name: string, state: Permission) {
			this.#name = name;
			this.#state = state;
		}
		get name(): string {
			return this.#name;
		}
		get state(): Permission {
			return this.#state;
		}
	}

	class FakePermissions implements PermissionsLike {
		query(descriptor: { name: string }): Promise<PermissionStatusLike> {
			const state = descriptor.name === "geolocation" ? browser.permission : "granted";
			return Promise.resolve(new FakePermissionStatus(descriptor.name, state));
		}
	}

	return { FakeGeolocation, FakePermissionStatus, FakePermissions };
}

let chromeMock: ChromeMock;
let documentObject: FakeDocument;
let windowObject: FakeWindow;
let geolocation: GeolocationLike;
let permissions: PermissionsLike;
let classes: ReturnType<typeof browserClasses>;

// a fresh page: the scripts not started, nothing dispatched yet
function freshPage(): void {
	vi.resetModules();
	pageVisible.length = 0;
	classes = browserClasses();
	documentObject = new FakeDocument();
	windowObject = new FakeWindow();
	geolocation = new classes.FakeGeolocation();
	permissions = new classes.FakePermissions();
	vi.stubGlobal("document", documentObject);
	vi.stubGlobal("window", windowObject);
	vi.stubGlobal("MouseEvent", FakeMouseEvent);
	vi.stubGlobal("Geolocation", classes.FakeGeolocation);
	vi.stubGlobal("Permissions", classes.FakePermissions);
	vi.stubGlobal("PermissionStatus", classes.FakePermissionStatus);
	vi.stubGlobal("navigator", { geolocation, permissions });
}

beforeEach(() => {
	vi.useFakeTimers();
	browser.permission = "prompt";
	browser.userAllows = false;
	browser.prompts = 0;

	chromeMock = installChromeMock();
	chromeMock.seedStorage({
		[STORAGE_KEY_GEO_ENABLED]: true,
		[STORAGE_KEY_GEO_POSITION]: {
			...PROVIDER,
			precision: "city",
			label: "Test City",
			updatedAt: Date.now(),
		},
	});

	freshPage();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

// both scripts start, in the given order, before any page script
async function startScripts(order: "main-first" | "config-first"): Promise<void> {
	const scripts =
		order === "main-first"
			? ["../src/content/geo-main", "../src/content/geo-config"]
			: ["../src/content/geo-config", "../src/content/geo-main"];
	for (const script of scripts) await import(script);
}

async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(2_000);
}

function locate(): Promise<{ position?: PositionLike; error?: ErrorLike }> {
	return new Promise((resolve) => {
		geolocation.getCurrentPosition(
			(position) => resolve({ position }),
			(error) => resolve({ error }),
		);
	});
}

async function located(): Promise<{ position?: PositionLike; error?: ErrorLike }> {
	const answer = locate();
	await settle();
	return answer;
}

function fixOf(position: PositionLike | undefined): Fix | undefined {
	if (!position) return undefined;
	return {
		lat: position.coords.latitude,
		lon: position.coords.longitude,
		accuracy: position.coords.accuracy,
	};
}

// whether an event a page saw carries the provider's position
function carriesPosition(event: Event): boolean {
	const values = [
		(event as CustomEvent).detail,
		(event as MessageEvent).data,
	].map((value) => (typeof value === "string" ? value : JSON.stringify(value ?? null)));
	return values.some((text) => text.includes(String(PROVIDER.lat)) || text.includes(String(PROVIDER.lon)));
}

test("the provider's position reaches no event a page can see", async () => {
	for (const order of ["main-first", "config-first"] as const) {
		freshPage();
		browser.permission = "granted";

		await startScripts(order);

		// the page: listens for the config, and asks for it again
		const heard: unknown[] = [];
		const offered: unknown[] = [];
		documentObject.addEventListener(GEO_CONFIG_EVENT, (event) => heard.push((event as CustomEvent).detail));
		documentObject.addEventListener(GEO_CHANNEL_EVENT, (event) => offered.push(event));
		windowObject.addEventListener(GEO_CONFIG_EVENT, (event) => heard.push((event as CustomEvent).detail));
		const pageStart = pageVisible.length;
		documentObject.dispatchEvent(new CustomEvent(GEO_REQUEST_EVENT));
		await settle();

		expect(heard, order).toEqual([]);
		expect(offered, order).toEqual([]);
		expect(pageVisible.filter(carriesPosition), order).toEqual([]);
		// after the page's start, nothing but its own request was dispatched where it can see
		expect(pageVisible.slice(pageStart).map((event) => event.type), order).toEqual([GEO_REQUEST_EVENT]);
	}
});

test("a page with the geolocation permission is told the provider's position", async () => {
	for (const order of ["main-first", "config-first"] as const) {
		freshPage();
		browser.permission = "granted";
		browser.prompts = 0;

		await startScripts(order);
		await settle();

		const answer = await located();
		expect(fixOf(answer.position), order).toEqual(PROVIDER);
		expect(browser.prompts, order).toBe(0);

		const updates: PositionLike[] = [];
		const id = geolocation.watchPosition((position) => updates.push(position));
		await settle();
		expect(updates.map(fixOf)[0], order).toEqual(PROVIDER);
		geolocation.clearWatch(id);
	}
});

test("a page without the geolocation permission is told no position", async () => {
	await startScripts("main-first");
	await settle();

	// the user blocks the browser's prompt
	browser.permission = "prompt";
	browser.userAllows = false;
	const blocked = await located();
	expect(blocked.position).toBeUndefined();
	expect(blocked.error?.code).toBe(1);
	expect(browser.prompts).toBe(1);

	// denied before: no prompt, no position
	browser.permission = "denied";
	const denied = await located();
	expect(denied.position).toBeUndefined();
	expect(denied.error?.code).toBe(1);
	expect(browser.prompts).toBe(1);

	const errors: ErrorLike[] = [];
	const updates: PositionLike[] = [];
	geolocation.watchPosition(
		(position) => updates.push(position),
		(error) => errors.push(error),
	);
	await settle();
	expect(updates).toEqual([]);
	expect(errors.map((error) => error.code)).toEqual([1]);
});

test("a page the user allows in the prompt is told the provider's position, never its real fix", async () => {
	await startScripts("config-first");
	await settle();

	browser.permission = "prompt";
	browser.userAllows = true;
	const answer = await located();

	expect(browser.prompts).toBe(1);
	expect(fixOf(answer.position)).toEqual(PROVIDER);
	expect(fixOf(answer.position)).not.toEqual(REAL_FIX);
});

test("the permission state a page reads is the browser's", async () => {
	await startScripts("main-first");
	await settle();

	browser.permission = "prompt";
	const status = await permissions.query({ name: "geolocation" });
	expect(status.state).toBe("prompt");
});

test("a page's own granted answer does not stand in for the permission", async () => {
	await startScripts("main-first");
	await settle();

	// the page makes every geolocation query answer "granted": a status of
	// another, granted permission, and a status getter that always says so
	classes.FakePermissions.prototype.query = function query() {
		return Promise.resolve(new classes.FakePermissionStatus("notifications", "granted"));
	};
	Object.defineProperty(classes.FakePermissionStatus.prototype, "state", { get: () => "granted" });
	Object.defineProperty(classes.FakePermissionStatus.prototype, "name", { get: () => "geolocation" });

	browser.permission = "prompt";
	browser.userAllows = false;
	const answer = await located();
	expect(answer.position).toBeUndefined();
	expect(answer.error?.code).toBe(1);
	expect(browser.prompts).toBe(1);
});

test("a channel a page offers after the start is ignored", async () => {
	await startScripts("main-first");
	await settle();
	browser.permission = "granted";

	// the page offers a channel of its own and sends a config of its own over it
	const forged = new FakeNode();
	documentObject.dispatchEvent(new FakeMouseEvent(GEO_CHANNEL_EVENT, { relatedTarget: forged }));
	forged.dispatchEvent(
		new CustomEvent(GEO_CONFIG_EVENT, {
			detail: JSON.stringify({ config: { active: true, lat: 1, lon: 2, accuracy: 3 } }),
		}),
	);
	await settle();

	const answer = await located();
	expect(fixOf(answer.position)).toEqual(PROVIDER);
});
