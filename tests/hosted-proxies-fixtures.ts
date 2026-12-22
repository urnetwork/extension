// What the tests of hosted proxies as a part of Pro share
// (src/utils/hosted-proxies.ts): the server's answers at the wire, and the parts
// of the browser that say that the proxy came off, a tab and the toolbar badge.
import { vi } from "vitest";
import type { ChromeMock } from "./chrome-mock";
import { makeJwt } from "./bridge/harness";

// a synthetic end of a grace
export const END = Date.UTC(2030, 0, 31, 9, 0, 0);
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

export const PAGE_URL = "chrome-extension://test-extension-id/src/popup/index.html";

/** GET /network/proxies for a network without Pro, as the server answers it. */
export function proxies(hosted?: "included" | "grace" | "pro_required", clientIds: string[] = []) {
	return {
		clients: clientIds.map((client_id) => ({ client_id })) as never[],
		plan: {
			pro: false,
			pro_features_enforced: true,
			...(hosted ? { hosted_proxies: hosted } : {}),
			...(hosted === "grace" ? { hosted_proxies_end_time: new Date(END).toISOString() } : {}),
		},
	};
}

export const REFUSAL_MESSAGE = "Hosted proxies, including the browser extension, are part of Pro.";

/** auth-client's refusal of a hosted proxy that needs Pro. */
export function proRefusal(flags: Record<string, boolean> = { upgrade_required: true, client_limit_exceeded: false }) {
	return {
		proxy_config_result: null,
		error: { message: REFUSAL_MESSAGE, reason: "proxy_pro_required", ...flags },
	};
}

export function clientId(n: number): string {
	return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** The n-th client the server provisions. */
export function provisioned(n: number) {
	return {
		by_client_jwt: makeJwt({ client_id: clientId(n) }),
		proxy_config_result: {
			auth_token: `SIGNED${n}`,
			instance_id: `aaaaaaaa-bbbb-cccc-dddd-${n.toString(16).padStart(12, "0")}`,
			proxy_host: "proxy.example.ur",
			https_proxy_port: 8443,
			api_base_url: "https://api.proxy.example.ur:8444",
		},
	};
}

export type BrowserUi = {
	/** the urls opened in tabs, in order */
	tabs: string[];
	/** the toolbar badge's text; "" for none */
	badge: () => string;
	/** whether the browser has a window to open a tab in */
	setWindow: (open: boolean) => void;
	/** an open popup's answer to the background's question whether it shows it */
	setPopup: (answer: unknown) => void;
};

/** The browser's tabs and toolbar icon, on `mock`. */
export function installBrowserUi(mock: ChromeMock): BrowserUi {
	const tabs: string[] = [];
	let text = "";
	let hasWindow = true;
	let popup: unknown;
	const record = mock.chrome.runtime.sendMessage.bind(mock.chrome.runtime) as (message: unknown) => Promise<unknown>;
	Object.assign(mock.chrome, {
		tabs: {
			create: vi.fn(async ({ url }: { url: string }) => {
				if (!hasWindow) throw new Error("No current window");
				tabs.push(url);
			}),
		},
		action: {
			setBadgeText: vi.fn(async (details: { text: string }) => {
				text = details.text;
			}),
			setBadgeBackgroundColor: vi.fn(async () => {}),
			setBadgeTextColor: vi.fn(async () => {}),
		},
	});
	Object.assign(mock.chrome.runtime, {
		getManifest: () => ({ version: "0.0.0-test", action: { default_popup: "src/popup/index.html" } }),
		sendMessage: async (message: { type?: string }) => {
			await record(message);
			return message.type === "HOSTED_PROXIES_ENDED" ? popup : undefined;
		},
	});
	return {
		tabs,
		badge: () => text,
		setWindow: (open) => {
			hasWindow = open;
		},
		setPopup: (answer) => {
			popup = answer;
		},
	};
}

/** Lets pending storage reads, api answers and serialized work settle. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
