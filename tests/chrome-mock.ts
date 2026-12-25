// Minimal hand-rolled chrome.* mock — exactly the surface the background
// bridge service touches, nothing more. Deliberately not a full WebExtension
// polyfill (no heavyweight dep): each API is an in-memory model plus call
// recorders so tests can assert both outcomes (what state the extension is in)
// and non-events (what was NOT touched — the zero-disruption property of
// REFRESH_JWT).
//
// Semantics mirrored from real chrome where the code under test depends on
// them:
//   • storage.local and storage.session get/set/remove support BOTH the promise and the callback
//     form (proxy-manager uses callbacks, the bridge uses await).
//   • storage values round-trip through structuredClone, like the real
//     serialization boundary, so tests catch accidental object aliasing.
//   • proxy.settings is Chrome's precedence model: policy over an extension
//     with priority over this extension over an extension that yields to it
//     over the system setting ({ mode: "system" }). get() answers the value in
//     effect with its levelOfControl; set() and clear() change this
//     extension's own value only, so a set under an extension with priority
//     changes nothing in effect, and a clear brings back what is under it.
//     Every set() and clear() is recorded; onChange listeners are registered,
//     and fired by tests that are about a change.
//   • storage.onChanged listeners are registered but never fired: tests drive
//     the bridge through its port protocol only, and firing change events
//     would make assertion ordering nondeterministic. (Code under test must
//     not RELY on the mock firing them; a test that is about a change
//     delivers it to onStorageChangedListeners by hand.)
//   • privacy.network.webRTCIPHandlingPolicy and networkPredictionEnabled
//     follow the same precedence model as proxy.settings (policy over an
//     extension with priority over this extension over the browser's
//     default: "default", and true). set() and clear() change this
//     extension's own value only; each is recorded. A test can make set()
//     fail with chrome.runtime.lastError, as a browser that refuses the value
//     does, or delete chrome.privacy, as a browser without the API.
//   • i18n.getMessage answers from the extension's generated catalogs
//     (public/_locales/<locale>/messages.json), English unless a test picks
//     another locale, and "" for a key the catalog lacks, as Chrome does.
//
// Install with installChromeMock(); each test gets a fresh instance.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type StorageChangeListener = (
	changes: Record<string, chrome.storage.StorageChange>,
	area: string,
) => void;

export type RecordedAlarm = { name: string; info: chrome.alarms.AlarmCreateInfo };

export type ProxyLevelOfControl =
	| "not_controllable"
	| "controlled_by_other_extensions"
	| "controllable_by_this_extension"
	| "controlled_by_this_extension";

export type ProxySettingChange = { value: unknown; levelOfControl: ProxyLevelOfControl };

export type PrivacySettingName = "webRTCIPHandlingPolicy" | "networkPredictionEnabled";

// one chrome.privacy.network setting: its layers, its calls, its listeners
export type PrivacySettingMock = {
	/** the value in effect */
	value: () => unknown;
	/** its levelOfControl for this extension */
	levelOfControl: () => ProxyLevelOfControl;
	/** this extension's own value, null when it set none or cleared it */
	ownValue: () => unknown;
	/** sets this extension's own value (as an earlier set() would have) */
	setOwnValue: (value: unknown) => void;
	/** another extension, with priority over this one, holds it (null: none) */
	setPriorityExtension: (value: unknown) => void;
	/** policy fixes it (null: no policy) */
	setPolicy: (value: unknown) => void;
	/** set() answers with this chrome.runtime.lastError message (null: sets apply) */
	failSets: (message: string | null) => void;
	setCalls: unknown[];
	clearCalls: unknown[];
	/** onChange listeners (the background's); fireChange delivers to them */
	onChangeListeners: Array<(details: ProxySettingChange) => void>;
	fireChange: () => void;
};

export type ChromeMock = {
	/** the object installed as globalThis.chrome */
	chrome: typeof chrome;

	// ---- in-memory state ----
	/** chrome.storage.local backing store */
	storageData: Map<string, unknown>;
	/** chrome.storage.session backing store */
	sessionData: Map<string, unknown>;
	/** the chrome.proxy.settings value in effect */
	proxyValue: () => unknown;
	/** its levelOfControl for this extension */
	levelOfControl: () => ProxyLevelOfControl;
	/** sets this extension's own proxy value (as an earlier set() would have) */
	setProxyValue: (value: unknown) => void;
	/** this extension's own value, null when it set none or cleared it */
	ownProxyValue: () => unknown;
	/** another extension, with priority over this one, holds the setting (null: none) */
	setPriorityExtensionProxy: (value: unknown) => void;
	/** another extension that yields to this one holds the setting (null: none) */
	setYieldingExtensionProxy: (value: unknown) => void;
	/** policy fixes the setting (null: no policy) */
	setPolicyProxy: (value: unknown) => void;
	/** currently scheduled alarms by name */
	alarms: Map<string, chrome.alarms.AlarmCreateInfo>;
	/** chrome.privacy.network's settings */
	privacy: Record<PrivacySettingName, PrivacySettingMock>;

	// ---- call recorders (reset with resetCalls) ----
	proxySettingsSetCalls: unknown[];
	proxySettingsClearCalls: unknown[];
	alarmCreateCalls: RecordedAlarm[];
	alarmClearCalls: string[];
	runtimeMessages: unknown[];
	resetCalls: () => void;

	// ---- listener registries ----
	onConnectListeners: Array<(port: chrome.runtime.Port) => void>;
	onAlarmListeners: Array<(alarm: chrome.alarms.Alarm) => void>;
	onInstalledListeners: Array<() => void>;
	onStartupListeners: Array<() => void>;
	onStorageChangedListeners: StorageChangeListener[];
	/** chrome.runtime.onMessage listeners (an extension page's); tests deliver to them */
	onMessageListeners: Array<(message: unknown) => void>;
	/** chrome.runtime.onMessageExternal listeners (a web page's messages) */
	onMessageExternalListeners: Array<
		(message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => unknown
	>;
	/** chrome.proxy.settings.onChange listeners; fireProxyChange delivers to them */
	onProxyChangeListeners: Array<(details: ProxySettingChange) => void>;
	fireProxyChange: () => void;
	/** chrome.proxy.onProxyError listeners (the background's); tests deliver to them */
	onProxyErrorListeners: Array<(details: { error: string; details: string; fatal: boolean }) => void>;
	/** chrome.runtime.onMessage listeners that answer (the background's), with their sendResponse */
	onMessageResponders: Array<
		(message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => boolean | void
	>;

	// ---- i18n ----
	/** answers chrome.i18n from this locale's catalog from now on */
	setLocale: (locale: string) => void;

	// ---- helpers ----
	seedStorage: (items: Record<string, unknown>) => void;
	getStored: (key: string) => unknown;
	/** signed in with `jwt`, as src/utils/network-credential.ts holds a sign-in */
	seedSignIn: (jwt: string) => void;
	/** the network token the extension holds; fails when one is stored */
	heldToken: () => unknown;
	/** the browser restarted: chrome.storage.session is empty */
	restartBrowser: () => void;
};

// the claims of a synthetic token (tests/bridge/harness.ts makeJwt)
function claimsOf(jwt: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
}

// the sender of a message from the extension's popup (chrome.runtime.getURL below)
export const POPUP_SENDER = Object.freeze({
	url: "chrome-extension://test-extension-id/src/popup/index.html",
}) as chrome.runtime.MessageSender;

function clone<T>(value: T): T {
	return value === undefined ? value : structuredClone(value);
}

const LOCALES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/_locales");
const catalogs = new Map<string, Record<string, { message: string }>>();

/** The extension's generated catalog for `locale` (public/_locales). */
export function catalog(locale: string): Record<string, { message: string }> {
	let messages = catalogs.get(locale);
	if (!messages) {
		messages = JSON.parse(readFileSync(path.join(LOCALES_DIR, locale, "messages.json"), "utf8")) as Record<
			string,
			{ message: string }
		>;
		catalogs.set(locale, messages);
	}
	return messages;
}

/** The text `key` has in `locale` (English by default), as chrome.i18n answers it. */
export function message(key: string, locale = "en"): string {
	return catalog(locale)[key]?.message ?? "";
}

export const SYSTEM_PROXY = { mode: "system" };

export function installChromeMock(): ChromeMock {
	const storageData = new Map<string, unknown>();
	const sessionData = new Map<string, unknown>();
	// the precedence layers of the proxy setting, highest first
	let policyProxy: unknown = null;
	let priorityExtensionProxy: unknown = null;
	let ownProxy: unknown = null;
	let yieldingExtensionProxy: unknown = null;
	const systemProxy: unknown = SYSTEM_PROXY;
	const alarms = new Map<string, chrome.alarms.AlarmCreateInfo>();
	let locale = "en";

	const proxySettingsSetCalls: unknown[] = [];
	const proxySettingsClearCalls: unknown[] = [];
	const alarmCreateCalls: RecordedAlarm[] = [];
	const alarmClearCalls: string[] = [];
	const runtimeMessages: unknown[] = [];

	const onConnectListeners: Array<(port: chrome.runtime.Port) => void> = [];
	const onAlarmListeners: Array<(alarm: chrome.alarms.Alarm) => void> = [];
	const onInstalledListeners: Array<() => void> = [];
	const onStartupListeners: Array<() => void> = [];
	const onStorageChangedListeners: StorageChangeListener[] = [];
	const onMessageListeners: Array<(message: unknown) => void> = [];
	const onMessageExternalListeners: ChromeMock["onMessageExternalListeners"] = [];
	const onProxyChangeListeners: Array<(details: ProxySettingChange) => void> = [];
	const onProxyErrorListeners: Array<(details: { error: string; details: string; fatal: boolean }) => void> = [];
	const onMessageResponders: ChromeMock["onMessageResponders"] = [];

	// a chrome.privacy.network setting with the browser's default under it
	function privacySetting(defaultValue: unknown): { api: unknown; mock: PrivacySettingMock } {
		let policy: unknown = null;
		let priority: unknown = null;
		let own: unknown = null;
		let failure: string | null = null;
		const setCalls: unknown[] = [];
		const clearCalls: unknown[] = [];
		const onChangeListeners: Array<(details: ProxySettingChange) => void> = [];
		const inEffect = (): ProxySettingChange => {
			if (policy !== null) return { value: policy, levelOfControl: "not_controllable" };
			if (priority !== null) return { value: priority, levelOfControl: "controlled_by_other_extensions" };
			if (own !== null) return { value: own, levelOfControl: "controlled_by_this_extension" };
			return { value: defaultValue, levelOfControl: "controllable_by_this_extension" };
		};
		const api = {
			get: (_details: unknown, callback: (details: ProxySettingChange) => void) => {
				const current = inEffect();
				callback({ value: clone(current.value), levelOfControl: current.levelOfControl });
			},
			set: (details: { value: unknown; scope?: string }, callback?: () => void) => {
				setCalls.push(clone(details));
				if (failure !== null) {
					chromeMock.runtime.lastError = { message: failure };
					try {
						callback?.();
					} finally {
						chromeMock.runtime.lastError = undefined;
					}
					return;
				}
				own = clone(details.value);
				callback?.();
			},
			clear: (details: { scope?: string }, callback?: () => void) => {
				clearCalls.push(clone(details));
				own = null;
				callback?.();
			},
			onChange: {
				addListener: (listener: (details: ProxySettingChange) => void) => {
					onChangeListeners.push(listener);
				},
			},
		};
		const mock: PrivacySettingMock = {
			value: () => clone(inEffect().value),
			levelOfControl: () => inEffect().levelOfControl,
			ownValue: () => clone(own),
			setOwnValue: (value: unknown) => {
				own = clone(value);
			},
			setPriorityExtension: (value: unknown) => {
				priority = clone(value);
			},
			setPolicy: (value: unknown) => {
				policy = clone(value);
			},
			failSets: (message: string | null) => {
				failure = message;
			},
			setCalls,
			clearCalls,
			onChangeListeners,
			fireChange: () => {
				const current = inEffect();
				for (const listener of [...onChangeListeners]) {
					listener({ value: clone(current.value), levelOfControl: current.levelOfControl });
				}
			},
		};
		return { api, mock };
	}

	const webRtcSetting = privacySetting("default");
	const predictionSetting = privacySetting(true);

	function proxyInEffect(): ProxySettingChange {
		if (policyProxy !== null) return { value: policyProxy, levelOfControl: "not_controllable" };
		if (priorityExtensionProxy !== null) {
			return { value: priorityExtensionProxy, levelOfControl: "controlled_by_other_extensions" };
		}
		if (ownProxy !== null) return { value: ownProxy, levelOfControl: "controlled_by_this_extension" };
		if (yieldingExtensionProxy !== null) {
			return { value: yieldingExtensionProxy, levelOfControl: "controllable_by_this_extension" };
		}
		return { value: systemProxy, levelOfControl: "controllable_by_this_extension" };
	}

	function storageGet(
		data: Map<string, unknown>,
		keys: string | string[] | null,
	): Record<string, unknown> {
		const result: Record<string, unknown> = {};
		const list = keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
		for (const key of list) {
			if (data.has(key)) {
				result[key] = clone(data.get(key));
			}
		}
		return result;
	}

	const storageArea = (data: Map<string, unknown>) => ({
		get: (keys: string | string[] | null, callback?: (items: Record<string, unknown>) => void) =>
			dual(storageGet(data, keys), callback),
		set: (items: Record<string, unknown>, callback?: () => void) => {
			for (const [key, value] of Object.entries(items)) {
				data.set(key, clone(value));
			}
			return dual(undefined as void, callback);
		},
		remove: (keys: string | string[], callback?: () => void) => {
			for (const key of Array.isArray(keys) ? keys : [keys]) {
				data.delete(key);
			}
			return dual(undefined as void, callback);
		},
	});

	// promise form when no callback is passed, callback form otherwise —
	// matching MV3 chrome
	function dual<T>(value: T, callback?: (value: T) => void): Promise<T> | void {
		if (typeof callback === "function") {
			callback(value);
			return;
		}
		return Promise.resolve(value);
	}

	const chromeMock = {
		storage: {
			local: storageArea(storageData),
			session: storageArea(sessionData),
			onChanged: {
				addListener: (listener: StorageChangeListener) => {
					onStorageChangedListeners.push(listener);
				},
				removeListener: (listener: StorageChangeListener) => {
					const index = onStorageChangedListeners.indexOf(listener);
					if (0 <= index) onStorageChangedListeners.splice(index, 1);
				},
			},
		},
		runtime: {
			// chrome.runtime.lastError is checked after every proxy.settings
			// callback; undefined means success
			lastError: undefined as chrome.runtime.LastError | undefined,
			getManifest: () => ({ version: "0.0.0-test" }),
			getURL: (resource: string) => `chrome-extension://test-extension-id/${resource}`,
			sendMessage: (message: unknown) => {
				runtimeMessages.push(clone(message));
				return Promise.resolve(undefined);
			},
			onInstalled: {
				addListener: (listener: () => void) => {
					onInstalledListeners.push(listener);
				},
			},
			onStartup: {
				addListener: (listener: () => void) => {
					onStartupListeners.push(listener);
				},
			},
			onConnect: {
				addListener: (listener: (port: chrome.runtime.Port) => void) => {
					onConnectListeners.push(listener);
				},
			},
			onMessage: {
				addListener: (listener: (message: unknown) => void) => {
					onMessageListeners.push(listener);
					onMessageResponders.push(listener as ChromeMock["onMessageResponders"][number]);
				},
				removeListener: (listener: (message: unknown) => void) => {
					const index = onMessageListeners.indexOf(listener);
					if (0 <= index) onMessageListeners.splice(index, 1);
					const responder = onMessageResponders.indexOf(listener as ChromeMock["onMessageResponders"][number]);
					if (0 <= responder) onMessageResponders.splice(responder, 1);
				},
				hasListener: (listener: (message: unknown) => void) => onMessageListeners.includes(listener),
			},
			// external messages from web pages: the background registers none
			// (tests/external-messages.test.ts delivers to whatever is here)
			onMessageExternal: {
				addListener: (listener: ChromeMock["onMessageExternalListeners"][number]) => {
					onMessageExternalListeners.push(listener);
				},
			},
		},
		// SSO (utils/sso.ts): a test replaces launchWebAuthFlow to answer with
		// the redirect URL; by default the flow is dismissed (no URL). There is
		// no tabs namespace: the manifest does not request "tabs". What is used,
		// chrome.tabs.create, update and onRemoved, needs no permission, and the
		// code does without (utils/hosted-proxies.ts, utils/pro-step.ts); its tests
		// add it.
		identity: {
			getRedirectURL: (path?: string) => `https://test-extension-id.chromiumapp.org/${path ?? ""}`,
			launchWebAuthFlow: (_options: unknown, callback?: (responseUrl?: string) => void) => {
				callback?.(undefined);
			},
		},
		alarms: {
			create: (name: string, info: chrome.alarms.AlarmCreateInfo) => {
				alarmCreateCalls.push({ name, info });
				alarms.set(name, info);
				return Promise.resolve();
			},
			clear: (name: string) => {
				alarmClearCalls.push(name);
				return Promise.resolve(alarms.delete(name));
			},
			// the alarm set under `name`, or undefined, as the promise form answers
			get: (name: string) => {
				const info = alarms.get(name);
				return Promise.resolve(
					info
						? {
								name,
								scheduledTime: info.when ?? Date.now() + (info.delayInMinutes ?? 0) * 60_000,
								periodInMinutes: info.periodInMinutes,
							}
						: undefined,
				);
			},
			onAlarm: {
				addListener: (listener: (alarm: chrome.alarms.Alarm) => void) => {
					onAlarmListeners.push(listener);
				},
			},
		},
		proxy: {
			onProxyError: {
				addListener: (listener: (details: { error: string; details: string; fatal: boolean }) => void) => {
					onProxyErrorListeners.push(listener);
				},
			},
			settings: {
				get: (
					_details: Record<string, unknown>,
					callback: (details: { value: unknown; levelOfControl: ProxyLevelOfControl }) => void,
				) => {
					const inEffect = proxyInEffect();
					callback({ value: clone(inEffect.value), levelOfControl: inEffect.levelOfControl });
				},
				set: (details: { value: unknown; scope?: string }, callback?: () => void) => {
					proxySettingsSetCalls.push(clone(details));
					ownProxy = clone(details.value);
					callback?.();
				},
				clear: (details: { scope?: string }, callback?: () => void) => {
					proxySettingsClearCalls.push(clone(details));
					ownProxy = null;
					callback?.();
				},
				onChange: {
					addListener: (listener: (details: ProxySettingChange) => void) => {
						onProxyChangeListeners.push(listener);
					},
				},
			},
		},
		privacy: {
			network: {
				webRTCIPHandlingPolicy: webRtcSetting.api,
				networkPredictionEnabled: predictionSetting.api,
			},
		},
		i18n: {
			getMessage: (key: string) => message(key, locale),
			getUILanguage: () => locale,
		},
	};

	const installed = chromeMock as unknown as typeof chrome;
	(globalThis as { chrome?: typeof chrome }).chrome = installed;

	return {
		chrome: installed,
		storageData,
		sessionData,
		proxyValue: () => clone(proxyInEffect().value),
		levelOfControl: () => proxyInEffect().levelOfControl,
		setProxyValue: (value: unknown) => {
			ownProxy = clone(value);
		},
		ownProxyValue: () => clone(ownProxy),
		setPriorityExtensionProxy: (value: unknown) => {
			priorityExtensionProxy = clone(value);
		},
		setYieldingExtensionProxy: (value: unknown) => {
			yieldingExtensionProxy = clone(value);
		},
		setPolicyProxy: (value: unknown) => {
			policyProxy = clone(value);
		},
		alarms,
		privacy: {
			webRTCIPHandlingPolicy: webRtcSetting.mock,
			networkPredictionEnabled: predictionSetting.mock,
		},
		proxySettingsSetCalls,
		proxySettingsClearCalls,
		alarmCreateCalls,
		alarmClearCalls,
		runtimeMessages,
		resetCalls: () => {
			proxySettingsSetCalls.length = 0;
			proxySettingsClearCalls.length = 0;
			alarmCreateCalls.length = 0;
			alarmClearCalls.length = 0;
			runtimeMessages.length = 0;
		},
		onConnectListeners,
		onAlarmListeners,
		onInstalledListeners,
		onStartupListeners,
		onStorageChangedListeners,
		onMessageListeners,
		onMessageExternalListeners,
		onProxyChangeListeners,
		onProxyErrorListeners,
		onMessageResponders,
		fireProxyChange: () => {
			const inEffect = proxyInEffect();
			for (const listener of [...onProxyChangeListeners]) {
				listener({ value: clone(inEffect.value), levelOfControl: inEffect.levelOfControl });
			}
		},
		setLocale: (next: string) => {
			locale = next;
		},
		seedStorage: (items: Record<string, unknown>) => {
			for (const [key, value] of Object.entries(items)) {
				storageData.set(key, clone(value));
			}
		},
		getStored: (key: string) => clone(storageData.get(key)),
		seedSignIn: (jwt: string) => {
			const { network_id, user_id, network_name, guest_mode } = claimsOf(jwt);
			storageData.set("signed_in_network", {
				networkId: network_id ?? null,
				userId: user_id ?? null,
				networkName: network_name ?? null,
				guestMode: Boolean(guest_mode),
			});
			sessionData.set("by_jwt", jwt);
		},
		heldToken: () => {
			if (storageData.has("by_jwt")) throw new Error("the network token is in chrome.storage.local");
			return clone(sessionData.get("by_jwt"));
		},
		restartBrowser: () => sessionData.clear(),
	};
}
