// A release build's bridge serves exactly https://ur.io's top frame: no dev
// origin, subdomain, other port or scheme, and no other host. Each surface
// checks the sender's exact origin (utils/origins.ts): the
// control port (bridge/background.ts) at connect and for every verb, the
// device-rpc port (bridge/device-rpc.ts), and the content script itself
// (bridge/content.ts), which stays inert off ur.io. The tests run as a release
// build (vitest.config.ts __EXTENSION_DEV_BUILD__ false).
import { expect, test, vi } from "vitest";
import { createBridgeHarness, makeJwt, NETWORK_ID } from "./harness";
import { installChromeMock } from "../chrome-mock";
import { DEVICE_RPC_PORT_NAME } from "../../src/bridge/protocol";
import { isAllowedSender, isAppOrigin } from "../../src/utils/origins";

const LOCALHOST_PAGE = "http://localhost:8099/";

test("the control bridge refuses a localhost page: no verb, SETUP and GET_USER included", async () => {
	const h = await createBridgeHarness();
	h.chrome.seedStorage({ by_jwt: makeJwt({ network_id: NETWORK_ID, network_name: "testnet" }) });

	const page = h.connectSender({ url: LOCALHOST_PAGE, origin: "http://localhost:8099", frameId: 0 });

	expect(page.disconnectedByService).toBe(true);
	expect(page.messageListenerCount()).toBe(0);
	expect(h.bridge.hasConnectedApp()).toBe(false);
	for (const verb of ["GET_USER", "GET_STATUS", "CONNECT", "DISCONNECT"]) {
		await expect(page.request(verb)).rejects.toThrow(/no message listener/);
	}
	await expect(page.request("SETUP", { authCode: "test-auth-code" })).rejects.toThrow(/no message listener/);
	expect(h.api.authNetworkClient).not.toHaveBeenCalled();
});

test("the control bridge refuses a sender whose origin and url disagree", async () => {
	const h = await createBridgeHarness();
	const forged = [
		{ url: "https://ur.io/app", origin: "http://localhost:8099", frameId: 0 },
		{ url: LOCALHOST_PAGE, origin: "https://ur.io", frameId: 0 },
	];
	for (const sender of forged) {
		const page = h.connectSender(sender);
		expect(page.disconnectedByService, JSON.stringify(sender)).toBe(true);
		expect(page.messageListenerCount(), JSON.stringify(sender)).toBe(0);
	}
});

test("the control bridge refuses ur.io in a subframe", async () => {
	const h = await createBridgeHarness();
	const page = h.connectSender({ url: "https://ur.io/app", origin: "https://ur.io", frameId: 3 });
	expect(page.disconnectedByService).toBe(true);
	expect(page.messageListenerCount()).toBe(0);
});

test("the control bridge serves ur.io's top frame", async () => {
	const h = await createBridgeHarness();
	const page = h.connectSender({ url: "https://ur.io/app", origin: "https://ur.io", frameId: 0 });
	expect(page.disconnectedByService).toBe(false);
	const res = await page.request("PING");
	expect(res.ok).toBe(true);
});

test("the device-rpc port refuses a localhost page", async () => {
	vi.resetModules();
	const chromeMock = installChromeMock();
	const { initDeviceRpcBridge } = await import("../../src/bridge/device-rpc");
	initDeviceRpcBridge();

	let disconnected = false;
	let listeners = 0;
	const port = {
		name: DEVICE_RPC_PORT_NAME,
		sender: { url: LOCALHOST_PAGE, origin: "http://localhost:8099", frameId: 0 },
		onMessage: { addListener: () => listeners++ },
		onDisconnect: { addListener: () => {} },
		postMessage: () => {},
		disconnect: () => {
			disconnected = true;
		},
	} as unknown as chrome.runtime.Port;
	for (const listener of chromeMock.onConnectListeners) listener(port);

	expect(disconnected).toBe(true);
	expect(listeners).toBe(0);
});

// a window as the content script sees it, on a page of the given origin
class FakeWindow {
	location: { origin: string };
	posts: Array<Record<string, unknown>> = [];
	listeners: Array<(event: Record<string, unknown>) => void> = [];

	constructor(origin: string) {
		this.location = { origin };
	}

	addEventListener(type: string, listener: (event: Record<string, unknown>) => void): void {
		if (type === "message") this.listeners.push(listener);
	}

	postMessage(message: Record<string, unknown>): void {
		this.posts.push(structuredClone(message));
	}

	deliver(data: Record<string, unknown>): void {
		for (const listener of this.listeners) listener({ data, origin: this.location.origin, source: this });
	}
}

async function loadContentScript(origin: string) {
	vi.resetModules();
	const windowObject = new FakeWindow(origin);
	const dataset: Record<string, string> = {};
	let connects = 0;
	vi.stubGlobal("window", windowObject);
	vi.stubGlobal("document", { documentElement: { dataset } });
	vi.stubGlobal("chrome", {
		runtime: {
			id: "extension-id",
			lastError: undefined,
			getManifest: () => ({ version: "1.2.3" }),
			connect: () => {
				connects++;
				return {
					onMessage: { addListener: () => {} },
					onDisconnect: { addListener: () => {} },
					postMessage: () => {},
				};
			},
		},
	});
	await import("../../src/bridge/content");
	return { windowObject, dataset, connects: () => connects };
}

test("the content script stays inert on a localhost page", async () => {
	const page = await loadContentScript("http://localhost:8099");

	page.windowObject.deliver({ urnb: 1, dir: "req", from: "page", id: "poc-1", verb: "PING" });
	page.windowObject.deliver({ urnb: 1, dir: "req", from: "page", id: "poc-2", verb: "GET_STATUS" });
	page.windowObject.deliver({
		urnb: 1,
		dir: "device-rpc",
		from: "page",
		kind: "OPEN",
		connectionId: "p1",
		instanceId: "instance-1",
	});

	expect(page.windowObject.listeners).toHaveLength(0);
	expect(page.windowObject.posts).toEqual([]);
	expect(page.dataset).toEqual({});
	expect(page.connects()).toBe(0);
});

test("the content script mounts on ur.io", async () => {
	const page = await loadContentScript("https://ur.io");
	expect(page.dataset.urnetworkExtension).toBe("1.2.3");
	expect(page.connects()).toBe(1);
	expect(page.windowObject.posts).toContainEqual(expect.objectContaining({ dir: "hello" }));
});

test("only a dev build serves local ur.io development", () => {
	const sender = { url: "http://localhost:5173/app", origin: "http://localhost:5173", frameId: 0 };
	expect(isAllowedSender(sender, false)).toBe(false);
	expect(isAllowedSender(sender, true)).toBe(true);
	expect(isAppOrigin("http://localhost:5173", true)).toBe(true);
	// even a dev build serves no other local host or scheme
	expect(isAppOrigin("http://127.0.0.1:5173", true)).toBe(false);
	expect(isAppOrigin("https://localhost.example", true)).toBe(false);
});
