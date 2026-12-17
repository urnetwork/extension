// The background answers runtime messages from the extension's own pages only
// (utils/extension-sender.ts). chrome.runtime.onMessage also hears the
// extension's content scripts, which run inside web pages' renderers (the
// geolocation companion on every page); the popup's commands (sign in with a
// code, connect, disconnect, location) are the popup's alone.
//
// The real background entry point is loaded on the chrome mock.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installChromeMock, POPUP_SENDER, type ChromeMock } from "./chrome-mock";
import { makeJwt, NETWORK_ID } from "./bridge/harness";

// the plugin's defineManifest returns the manifest it is given
vi.mock("@crxjs/vite-plugin", () => ({ defineManifest: (manifest: unknown) => manifest }));

const STORED = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });

// a content script on a web page, as Chrome reports it
const CONTENT_SCRIPT_SENDER = {
	url: "https://site.example/page",
	origin: "https://site.example",
	frameId: 0,
	tab: { id: 7 },
} as unknown as chrome.runtime.MessageSender;

const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

let mock: ChromeMock;
let signInWithCode: ReturnType<typeof vi.fn>;
let connectFromPopup: ReturnType<typeof vi.fn>;
let disconnectFromPopup: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	vi.resetModules();
	mock = installChromeMock();
	vi.doMock("../src/bridge/api", () => ({
		authNetworkClient: vi.fn(),
		removeNetworkClient: vi.fn(async () => true),
		activeProxyClientIds: vi.fn(async () => null),
		subscriptionBalance: vi.fn(async () => null),
	}));
	signInWithCode = vi.fn(async () => ({ success: false, code: "auth_code_refused" }));
	connectFromPopup = vi.fn(async () => ({ ok: false, error: "test" }));
	disconnectFromPopup = vi.fn(async () => null);
	vi.doMock("../src/bridge/background", async (importOriginal) => ({
		...(await importOriginal<typeof import("../src/bridge/background")>()),
		signInWithCode,
		connectFromPopup,
		disconnectFromPopup,
	}));
	// the background's start (restore after 2 s) never runs here
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	mock.seedStorage({ by_jwt: STORED, network_name: "testnet" });
	await import("../src/background/index");
	await settle();
	mock.resetCalls();
});

afterEach(() => {
	vi.useRealTimers();
});

function send(message: Record<string, unknown>, sender: chrome.runtime.MessageSender): { answered: boolean } {
	let answered = false;
	for (const responder of mock.onMessageResponders) {
		if (responder(message, sender, () => {}) === true) answered = true;
	}
	return { answered };
}

test("a content script's popup commands are not answered", async () => {
	const commands = [
		{ type: "POPUP_CODE_SIGN_IN", authCode: "test-auth-code" },
		{ type: "POPUP_CONNECT" },
		{ type: "POPUP_DISCONNECT" },
		{ type: "POPUP_END_SESSION" },
		{ type: "CHANGE_LOCATION", locationId: "location-1" },
		{ type: "START_SSO" },
		{ type: "GET_VPN_STATE" },
	];
	for (const command of commands) {
		expect(send(command, CONTENT_SCRIPT_SENDER).answered, command.type).toBe(false);
	}
	await settle();

	expect(signInWithCode).not.toHaveBeenCalled();
	expect(connectFromPopup).not.toHaveBeenCalled();
	expect(disconnectFromPopup).not.toHaveBeenCalled();
	expect(mock.getStored("by_jwt")).toBe(STORED);
});

test("a message with no sender page is not answered", () => {
	expect(send({ type: "POPUP_CODE_SIGN_IN", authCode: "test-auth-code" }, {}).answered).toBe(false);
	expect(signInWithCode).not.toHaveBeenCalled();
});

test("the popup's commands are answered", async () => {
	expect(send({ type: "POPUP_CODE_SIGN_IN", authCode: "test-auth-code" }, POPUP_SENDER).answered).toBe(true);
	expect(send({ type: "POPUP_CONNECT" }, POPUP_SENDER).answered).toBe(true);
	await settle();
	expect(signInWithCode).toHaveBeenCalledWith("test-auth-code");
	expect(connectFromPopup).toHaveBeenCalled();
});
