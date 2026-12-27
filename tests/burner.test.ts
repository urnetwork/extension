// Burner in web pages, the background's part (src/burner): the page's address is the
// browser's word alone, a secret goes to the document that asked and is kept nowhere,
// ending the page takes the prompt back, and nothing runs in pages of a browser that
// the app didn't let in. The app is a fake native host.
import { beforeEach, expect, test, vi } from "vitest";
import { installChromeMock, type ChromeMock } from "./chrome-mock";

const PAGE = "https://login.site.example";
const EXTENSION = "test-extension-id";

type Listener<T extends unknown[]> = (...args: T) => void;

function event<T extends unknown[]>() {
	const listeners: Array<Listener<T>> = [];
	return {
		api: { addListener: (listener: Listener<T>) => void listeners.push(listener) },
		fire: (...args: T) => {
			for (const listener of [...listeners]) listener(...args);
		},
	};
}

type Request = { id: number; method: string; params: Record<string, unknown> };
type Answer = (request: Request) => unknown;

/** One run of the native host. */
class NativePort {
	readonly requests: Request[] = [];
	disconnected = false;
	private message = event<[unknown]>();
	private end = event<[]>();
	readonly onMessage = this.message.api;
	readonly onDisconnect = this.end.api;
	readonly answer: Answer | null;

	constructor(answer: Answer | null) {
		this.answer = answer;
		// a host that isn't there ends by itself
		if (!answer) queueMicrotask(() => this.end.fire());
	}

	postMessage(request: Request): void {
		this.requests.push(request);
		const result = this.answer?.(request);
		if (result === undefined) return;
		queueMicrotask(() => {
			if (!this.disconnected) this.message.fire({ jsonrpc: "2.0", id: request.id, result });
		});
	}

	disconnect(): void {
		this.disconnected = true;
	}
}

let mock: ChromeMock;
let natives: NativePort[];
let scripts: Map<string, unknown>;
let granted: boolean;
let answer: Answer | null;
const permissionsAdded = { fire: (() => {}) as (permissions: unknown) => void };
const permissionsRemoved = { fire: (() => {}) as (permissions: unknown) => void };
let opened: number;

const settle = async () => {
	for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const requests = () => natives.flatMap((native) => native.requests);

type FakePort = {
	port: chrome.runtime.Port;
	answers: Array<{ id: number; answer: Record<string, unknown> }>;
	send: (message: unknown) => void;
	end: () => void;
};

function pagePort(sender: Partial<chrome.runtime.MessageSender>): FakePort {
	const message = event<[unknown]>();
	const end = event<[]>();
	const answers: FakePort["answers"] = [];
	const port = {
		name: "urnetwork-burner",
		sender: { id: EXTENSION, ...sender },
		onMessage: message.api,
		onDisconnect: end.api,
		postMessage: (value: FakePort["answers"][number]) => void answers.push(value),
		disconnect: () => {},
	} as unknown as chrome.runtime.Port;
	for (const listener of mock.onConnectListeners) listener(port);
	return { port, answers, send: message.fire, end: end.fire };
}

const topFrame = { origin: PAGE, frameId: 0, tab: { id: 1, url: `${PAGE}/a` } as chrome.tabs.Tab };

beforeEach(async () => {
	vi.resetModules();
	mock = installChromeMock();
	natives = [];
	scripts = new Map();
	granted = true;
	opened = 0;
	answer = null;
	const added = event<[unknown]>();
	const removed = event<[unknown]>();
	permissionsAdded.fire = added.fire;
	permissionsRemoved.fire = removed.fire;
	const api = globalThis.chrome as unknown as Record<string, Record<string, unknown>>;
	api.runtime.id = EXTENSION;
	api.runtime.connectNative = (name: string) => {
		expect(name).toBe("network.ur.ur");
		const native = new NativePort(answer);
		natives.push(native);
		return native;
	};
	api.permissions = { contains: async () => granted, onAdded: added.api, onRemoved: removed.api };
	api.action = {
		openPopup: async () => {
			opened += 1;
		},
	};
	api.scripting = {
		getRegisteredContentScripts: async () => [...scripts.values()],
		registerContentScripts: async (list: Array<{ id: string }>) => {
			for (const script of list) scripts.set(script.id, script);
		},
		unregisterContentScripts: async ({ ids }: { ids: string[] }) => {
			for (const id of ids) scripts.delete(id);
		},
	};
	let last: Promise<unknown> = Promise.resolve();
	vi.stubGlobal("navigator", {
		userAgent: "",
		locks: {
			request: (_name: string, work: () => Promise<unknown>) => {
				last = last.then(work, work);
				return last;
			},
		},
	});
});

async function start(): Promise<void> {
	const { initBurner } = await import("../src/burner/background");
	initBurner();
	await settle();
}

test("a browser that never pressed Connect Burner runs nothing and asks nothing", async () => {
	granted = false;
	await start();
	expect(natives).toEqual([]);
	expect(scripts.size).toBe(0);
	const { burnerState } = await import("../src/burner/session");
	expect(await burnerState()).toMatchObject({ state: "unpaired", action: "pair", text: "browser_fill_connect" });
	expect(natives).toEqual([]);
});

test("only an https document of the tab's own site asks", async () => {
	const { pageOrigin } = await import("../src/burner/background");
	const of = (sender: object) => pageOrigin({ id: EXTENSION, ...topFrame, ...sender } as chrome.runtime.MessageSender);
	expect(of({})).toBe(PAGE);
	expect(of({ frameId: 3 })).toBe(PAGE);
	expect(of({ frameId: 3, tab: { url: "https://other.example/" } })).toBe("");
	expect(of({ frameId: 3, tab: {} })).toBe("");
	expect(of({ origin: "http://login.site.example" })).toBe("");
	expect(of({ origin: "null" })).toBe("");
	expect(of({ origin: undefined, url: `${PAGE}/a` })).toBe("");
	expect(of({ id: "another-extension" })).toBe("");
	expect(of({ tab: undefined })).toBe("");
});

test("a page's request carries the browser's word for its address, whatever the page says", async () => {
	answer = ({ method }) => (method === "mail.browser.logins" ? { logins: [], makes_address: true } : { state: "paired", text: "browser_fill_paired" });
	await start();
	const page = pagePort(topFrame);
	page.send({ id: 1, ask: { ask: "logins", field: "password", origin: "https://bank.example", browser_id: "x" } });
	await settle();
	expect(requests().at(-1)).toMatchObject({ method: "mail.browser.logins", params: { origin: PAGE, browser_id: "" } });
	expect(page.answers).toEqual([{ id: 1, answer: { logins: [], makes_address: true } }]);

	const frame = pagePort({ ...topFrame, frameId: 2, origin: "https://ads.example" });
	const before = requests().length;
	frame.send({ id: 1, ask: { ask: "fill", entryId: "e", field: "password" } });
	await settle();
	expect(requests().length).toBe(before);
	expect(frame.answers[0].answer).toEqual({ refused: "page", text: "browser_fill_page" });
});

test("a password goes to the page that asked, and is kept nowhere", async () => {
	const secret = Buffer.from("correct horse").toString("base64");
	answer = () => ({ username: "me@site.example", password: secret });
	await start();
	const page = pagePort(topFrame);
	const other = pagePort(topFrame);
	page.send({ id: 4, ask: { ask: "fill", entryId: "e1", field: "password" } });
	await settle();
	expect(page.answers).toEqual([{ id: 4, answer: { username: "me@site.example", password: secret } }]);
	expect(other.answers).toEqual([]);
	expect(natives.at(-1)?.disconnected).toBe(true);
	const stored = JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.session.get(null)]);
	expect(stored).not.toContain(secret);
	expect(stored).not.toContain("me@site.example");
});

test("a page that ends, or takes its request back, ends the prompt in the app", async () => {
	answer = () => undefined;
	await start();
	const page = pagePort(topFrame);
	page.send({ id: 1, ask: { ask: "fill", entryId: "e1", field: "password" } });
	page.send({ id: 2, ask: { ask: "address" } });
	await settle();
	expect(natives.length).toBe(2);
	page.send({ cancel: 1 });
	await settle();
	expect(natives.map((native) => native.disconnected)).toEqual([true, false]);
	page.end();
	await settle();
	expect(natives.map((native) => native.disconnected)).toEqual([true, true]);
});

test("connecting goes on after the browser's question closed the popup, and pages get the scripts once the app allows it", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		granted = false;
		await start();
		const { setBurnerConnecting } = await import("../src/burner/session");
		await setBurnerConnecting("asked");
		let state: Record<string, unknown> = { state: "unpaired", text: "browser_fill_connect", action: "pair" };
		answer = ({ method }) => {
			if (method === "mail.browser.pair") state = { state: "waiting", browser_id: "b1", code: "123 456", text: "browser_fill_compare" };
			return state;
		};
		granted = true;
		permissionsAdded.fire({ permissions: ["nativeMessaging", "scripting"], origins: ["<all_urls>"] });
		await settle();
		expect(opened).toBe(1);
		expect(requests().filter((request) => request.method === "mail.browser.pair").length).toBe(1);
		expect(scripts.size).toBe(0);
		state = { state: "paired", network: "home", text: "browser_fill_paired", action: "unpair" };
		await vi.advanceTimersByTimeAsync(2_000);
		await settle();
		expect(requests().at(-1)).toMatchObject({ method: "mail.browser.state", params: { browser_id: "b1" } });
		expect([...scripts.values()]).toMatchObject([
			{ id: "burner-fill", js: ["burner-fill.js"], matches: ["https://*/*"] },
			{ id: "burner-passkeys", js: ["burner-passkeys.js"], matches: ["https://*/*"], world: "MAIN" },
		]);
		expect(requests().filter((request) => request.method === "mail.browser.pair").length).toBe(1);
	} finally {
		vi.useRealTimers();
	}
});

test("a refusal in the app doesn't ask again", async () => {
	const { burnerState, setBurnerConnecting } = await import("../src/burner/session");
	await setBurnerConnecting("waiting");
	answer = () => ({ state: "unpaired", text: "browser_fill_connect", action: "pair" });
	await burnerState();
	await burnerState();
	expect(requests().map((request) => request.method)).toEqual(["mail.browser.state", "mail.browser.state"]);
});

test("an update brings the scripts back, and an app that took the browser out ends them", async () => {
	await chrome.storage.local.set({ burner_paired: true, burner_browser_id: "b1" });
	await start();
	expect(scripts.size).toBe(2);
	answer = () => ({ refused: "unpaired", text: "browser_fill_connect" });
	const page = pagePort(topFrame);
	page.send({ id: 1, ask: { ask: "logins", field: "password" } });
	await settle();
	expect(scripts.size).toBe(0);
	expect(await chrome.storage.local.get(["burner_paired", "burner_browser_id"])).toEqual({});
});

test("the person's taking back in the browser ends the scripts", async () => {
	await chrome.storage.local.set({ burner_paired: true, burner_browser_id: "b1" });
	await start();
	granted = false;
	permissionsRemoved.fire({ permissions: ["nativeMessaging"], origins: [] });
	await settle();
	expect(scripts.size).toBe(0);
});

test("without the app, or in a context older than the permission, it says which", async () => {
	const { burnerState } = await import("../src/burner/session");
	expect(await burnerState()).toMatchObject({ state: "not_ready", text: "browser_fill_no_app" });
	delete (globalThis.chrome.runtime as unknown as Record<string, unknown>).connectNative;
	expect(await burnerState()).toMatchObject({ state: "not_ready", text: "browser_fill_restart" });
});

test("Firefox is asked for what leaves the browser too, where it knows the word", async () => {
	const { burnerAccess } = await import("../src/burner/access");
	expect(burnerAccess("Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0").data_collection).toEqual(["authenticationInfo", "browsingActivity"]);
	expect(burnerAccess("Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0")).not.toHaveProperty("data_collection");
	expect(burnerAccess("Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0")).not.toHaveProperty("data_collection");
});
