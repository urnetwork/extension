// App content-channel bridge (page side).
//
// Injected on ur.io (a dev build also on local ur.io development,
// utils/origins.ts), and mounted only there: on any other page it does nothing,
// not even the mount marker. Relays window.postMessage requests from
// the page to the background bridge service over a long-lived Port, relays
// responses and events back, and announces itself so the page can detect that
// the channel is mounted. This is the only page↔extension channel that works
// uniformly on Chrome, Edge, Brave AND Firefox (Firefox does not support
// externally_connectable messaging from web pages). Frame shapes and the port
// name are defined in protocol.ts.
import {
	BRIDGE_CAPABILITIES,
	BRIDGE_PORT_NAME,
	DEVICE_RPC_PORT_NAME,
	EXTENSION_SENDER,
	PAGE_FRAME_MARKER,
	type DeviceRpcPageFrame,
	type PageRequestFrame,
} from "./protocol";
import { isAppOrigin } from "../utils/origins";
import { DEV_BUILD } from "../utils/dev-build";

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 10_000;

let port: chrome.runtime.Port | null = null;
let reconnectDelay = RECONNECT_MIN_MS;
let closed = false;
let devicePort: chrome.runtime.Port | null = null;
const deviceConnections = new Set<string>();

// request ids in flight, so a dropped port can fail them fast
const pending = new Set<string | number>();

function extensionVersion(): string {
	try {
		return chrome.runtime.getManifest().version;
	} catch {
		return "";
	}
}

function post(message: Record<string, unknown>): void {
	try {
		window.postMessage(
			{ urnb: PAGE_FRAME_MARKER, from: EXTENSION_SENDER, ...message },
			window.location.origin,
		);
	} catch {
		// page gone
	}
}

function announce(): void {
	post({ dir: "hello", version: extensionVersion() });
}

function failPending(): void {
	for (const id of pending) {
		post({ dir: "res", id, ok: false, error: "disconnected", code: "disconnected" });
	}
	pending.clear();
}

function connectPort(): chrome.runtime.Port | null {
	if (closed) return null;
	if (port) return port;
	try {
		port = chrome.runtime.connect({ name: BRIDGE_PORT_NAME });
	} catch {
		// extension reloaded/uninstalled — this content script instance is orphaned
		closed = true;
		return null;
	}

	port.onMessage.addListener((msg: Record<string, unknown>) => {
		if (!msg || typeof msg !== "object") return;
		if (msg.dir === "res") {
			pending.delete(msg.id as string | number);
		}
		post(msg);
	});

	port.onDisconnect.addListener(() => {
		port = null;
		failPending();
		if (chrome.runtime?.lastError || !chrome.runtime?.id) {
			// invalidated context: stop trying
			closed = true;
			return;
		}
		// The MV3 service worker idles out and drops ports; reconnect with
		// backoff so events keep flowing while the page is open.
		setTimeout(() => {
			const p = connectPort();
			if (p) {
				reconnectDelay = RECONNECT_MIN_MS;
				announce();
			} else if (!closed) {
				reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
			}
		}, reconnectDelay);
	});

	return port;
}

function sanitizeDeviceFrame(data: DeviceRpcPageFrame): Record<string, unknown> | null {
	if (data.urnb !== PAGE_FRAME_MARKER || data.dir !== "device-rpc" || data.from === EXTENSION_SENDER) return null;
	if (typeof data.connectionId !== "string" || !data.connectionId || 128 < data.connectionId.length) return null;
	switch (data.kind) {
		case "OPEN":
			if (typeof data.instanceId !== "string" || !data.instanceId) return null;
			return { dir: "device-rpc", kind: "OPEN", connectionId: data.connectionId, instanceId: data.instanceId };
		case "FRAME":
			if (!Number.isSafeInteger(data.sequence) || (data.sequence as number) <= 0 || typeof data.data !== "string" || !Number.isSafeInteger(data.byteLength)) return null;
			return { dir: "device-rpc", kind: "FRAME", connectionId: data.connectionId, sequence: data.sequence, data: data.data, byteLength: data.byteLength };
		case "FRAME_RECEIVED":
			if (!Number.isSafeInteger(data.sequence) || (data.sequence as number) <= 0) return null;
			return { dir: "device-rpc", kind: "FRAME_RECEIVED", connectionId: data.connectionId, sequence: data.sequence };
		case "CLOSE":
			return { dir: "device-rpc", kind: "CLOSE", connectionId: data.connectionId };
		default:
			return null;
	}
}

function connectDevicePort(): chrome.runtime.Port | null {
	if (devicePort) return devicePort;
	try {
		devicePort = chrome.runtime.connect({ name: DEVICE_RPC_PORT_NAME });
	} catch {
		return null;
	}
	const connectedPort = devicePort;
	connectedPort.onMessage.addListener((msg: Record<string, unknown>) => {
		if (!msg || msg.dir !== "device-rpc" || typeof msg.connectionId !== "string") return;
		if (!deviceConnections.has(msg.connectionId)) return;
		if (msg.kind === "CLOSED") deviceConnections.delete(msg.connectionId);
		post(msg);
	});
	connectedPort.onDisconnect.addListener(() => {
		if (devicePort === connectedPort) devicePort = null;
		for (const connectionId of deviceConnections) {
			post({
				dir: "device-rpc",
				kind: "CLOSED",
				connectionId,
				reason: "extension device rpc channel disconnected",
			});
		}
		deviceConnections.clear();
	});
	return connectedPort;
}

function onPageMessage(event: MessageEvent): void {
	// only same-window, same-origin page messages, on a page the bridge serves
	if (event.source !== window) return;
	if (event.origin !== window.location.origin) return;
	if (!isAppOrigin(event.origin, DEV_BUILD)) return;
	const data = event.data as (PageRequestFrame & DeviceRpcPageFrame) | null;
	if (data?.dir === "device-rpc") {
		const frame = sanitizeDeviceFrame(data);
		if (!frame) return;
		const connectionId = frame.connectionId as string;
		if (frame.kind === "OPEN") deviceConnections.add(connectionId);
		const p = connectDevicePort();
		if (!p) {
			deviceConnections.delete(connectionId);
			post({ dir: "device-rpc", kind: "CLOSED", connectionId, reason: "extension device rpc unavailable" });
			return;
		}
		try {
			p.postMessage(frame);
		} catch {
			deviceConnections.delete(connectionId);
			post({ dir: "device-rpc", kind: "CLOSED", connectionId, reason: "extension device rpc disconnected" });
		}
		return;
	}
	if (!data || data.urnb !== PAGE_FRAME_MARKER || data.dir !== "req") return;
	if (data.from === EXTENSION_SENDER) return; // ignore our own posts
	const { id, verb, payload } = data;
	if (id == null || typeof verb !== "string") return;

	if (verb === "PING") {
		// answered here, with what this version's bridge does (protocol.ts)
		post({ dir: "res", id, ok: true, data: { version: extensionVersion(), ...BRIDGE_CAPABILITIES } });
		return;
	}

	const p = connectPort();
	if (!p) {
		post({ dir: "res", id, ok: false, error: "unavailable", code: "unavailable" });
		return;
	}

	pending.add(id);
	try {
		p.postMessage({ id, verb, payload });
	} catch {
		pending.delete(id);
		post({ dir: "res", id, ok: false, error: "disconnected", code: "disconnected" });
	}
}

// The manifest injects this script on app origins only; the check here keeps it
// inert anywhere else all the same (a page the manifest's matches let through,
// a frame navigated away), so no other page sees the marker or the hello.
if (isAppOrigin(window.location.origin, DEV_BUILD)) {
	window.addEventListener("message", onPageMessage);

	// mount marker (usable before any messaging) + initial hello
	try {
		document.documentElement.dataset.urnetworkExtension = extensionVersion();
	} catch {
		// documentElement not ready — hello still announces
	}
	connectPort();
	announce();
}
