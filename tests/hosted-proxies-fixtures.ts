// What the tests of hosted proxies as a part of Pro share
// (src/utils/hosted-proxies.ts): the server's answers at the wire, and the parts
// of the browser that say that the proxy came off, a tab and the toolbar badge.
import { vi } from "vitest";
import type { ProOffer } from "@urnetwork/sdk/client";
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

/** A year of Pro with a trial, as the server's prices come to it: synthetic numbers. */
export const TRIAL_OFFER: ProOffer = {
	yearlyPrice: 48,
	firstYearPrice: 0,
	percentOff: 0,
	offerEndTime: 0,
	currency: "USD",
	trialDays: 9,
	buttonKey: "start_free_trial",
	termsKey: "plan_terms_yearly",
	noteKey: "trial_rule_note",
};

/** The same without a trial. */
export const PLAIN_OFFER: ProOffer = {
	...TRIAL_OFFER,
	trialDays: 0,
	buttonKey: "get_pro",
	termsKey: "plan_terms_yearly_billed_today",
	noteKey: "",
};

/** The same with the welcome offer until `end`. */
export function welcomeOffer(end: number): ProOffer {
	return {
		...TRIAL_OFFER,
		firstYearPrice: 36,
		percentOff: 25,
		offerEndTime: end,
		buttonKey: "offer_cta_start_trial_percent_off",
		termsKey: "offer_terms_first_year",
	};
}

export const REFUSAL_MESSAGE = "Hosted proxies and the browser extension come with UR Pro.";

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
	/** the urls opened in tabs, in order; the n-th has the id 100 + n */
	tabs: string[];
	/** the ids of the tabs brought back into view, in order */
	focused: number[];
	/** the user closes a tab */
	closeTab: (id: number) => void;
	/** the toolbar badge's text; "" for none */
	badge: () => string;
	/** the toolbar icon's hover text as last set; "" for the extension's name */
	iconTitle: () => string;
	/** whether the browser has a window to open a tab in */
	setWindow: (open: boolean) => void;
	/** an open popup's answer to the background's question whether it shows it */
	setPopup: (answer: unknown) => void;
};

/** The browser's tabs and toolbar icon, on `mock`. */
export function installBrowserUi(mock: ChromeMock): BrowserUi {
	const tabs: string[] = [];
	const focused: number[] = [];
	const closed = new Set<number>();
	const onRemoved: Array<(tabId: number) => void> = [];
	let text = "";
	let title = "";
	let hasWindow = true;
	let popup: unknown;
	const record = mock.chrome.runtime.sendMessage.bind(mock.chrome.runtime) as (message: unknown) => Promise<unknown>;
	Object.assign(mock.chrome, {
		tabs: {
			create: vi.fn(async ({ url }: { url: string }) => {
				if (!hasWindow) throw new Error("No current window");
				tabs.push(url);
				return { id: 100 + tabs.length, windowId: 1 };
			}),
			update: vi.fn(async (id: number) => {
				if (closed.has(id)) throw new Error(`No tab with id: ${id}.`);
				focused.push(id);
				return { id, windowId: 1 };
			}),
			onRemoved: { addListener: (listener: (tabId: number) => void) => onRemoved.push(listener) },
		},
		windows: { update: vi.fn(async () => ({})) },
		action: {
			setBadgeText: vi.fn(async (details: { text: string }) => {
				text = details.text;
			}),
			setBadgeBackgroundColor: vi.fn(async () => {}),
			setBadgeTextColor: vi.fn(async () => {}),
			setTitle: vi.fn(async (details: { title: string }) => {
				title = details.title;
			}),
		},
	});
	Object.assign(mock.chrome.runtime, {
		getManifest: () => ({ version: "0.0.0-test", action: { default_popup: "src/popup/index.html" } }),
		sendMessage: async (message: { type?: string }) => {
			await record(message);
			if (message.type === "HOSTED_PROXIES_ENDED") return popup;
			// the background read the plan
			return message.type === "HOSTED_PROXIES" ? { success: true, read: true } : undefined;
		},
	});
	return {
		tabs,
		focused,
		closeTab: (id) => {
			closed.add(id);
			for (const listener of onRemoved) listener(id);
		},
		badge: () => text,
		iconTitle: () => title,
		setWindow: (open) => {
			hasWindow = open;
		},
		setPopup: (answer) => {
			popup = answer;
		},
	};
}

/** From now on `mock`'s local storage tells its listeners of each change, as the browser does. */
export function announceStorage(mock: ChromeMock): void {
	const local = mock.chrome.storage.local as unknown as {
		set: (items: Record<string, unknown>) => Promise<void>;
		remove: (keys: string | string[]) => Promise<void>;
	};
	const { set, remove } = local;
	const announce = (before: Map<string, unknown>, keys: string[]) => {
		const changes: Record<string, chrome.storage.StorageChange> = {};
		for (const key of keys) {
			const [oldValue, newValue] = [before.get(key), mock.getStored(key)];
			if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) changes[key] = { oldValue, newValue };
		}
		if (Object.keys(changes).length === 0) return;
		for (const listener of [...mock.onStorageChangedListeners]) listener(changes, "local");
	};
	local.set = async (items) => {
		const before = new Map(mock.storageData);
		await set(items);
		announce(before, Object.keys(items));
	};
	local.remove = async (keys) => {
		const before = new Map(mock.storageData);
		await remove(keys);
		announce(before, Array.isArray(keys) ? keys : [keys]);
	};
}

/** Lets pending storage reads, api answers and serialized work settle. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
