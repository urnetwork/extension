// The browser's proxy settings for the install's one hosted proxy
// (bridge/background.ts): Chromium chrome.proxy fixed_servers with one
// singleProxy and the bypass list, Firefox a proxy.onRequest listener that
// answers every request with the one proxy.
//
// Connected traffic is held (connect/CODESTYLE.md, "Connected apps hold
// traffic until a provider is available", owner 2026-12-16). While the proxy
// is set, every request that is not on the bypass list goes to the proxy and
// nowhere else: Firefox's listener lists no direct
// fallback, and nothing takes the proxy off because it stops answering
// (utils/proxy-health.ts). A request through a proxy that does not answer
// fails, and the browser's pages retry it, until the proxy answers or the
// user presses Disconnect. Until 2026-12-16 a kill switch that was off let a
// Firefox request fail over to direct after 5 s, and let the Chromium health
// check take the proxy off after three failed checks; out of balance already
// held the traffic (owner, 2026-11-11). The extension has no kill switch since
// (owner, 2026-12-16). The bypass list is unchanged: the operator's services
// and the local network (utils/bypass-rules.ts).
//
// Firefox's listener is registered once, at the background's top level, and
// stays registered (registerFirefoxListener). Firefox wakes a suspended
// background for a listener registered there, and holds the request until the
// listener answers; one added later, after the saved connection was read, does
// not wake it, so the requests of a suspended or restarting background went by
// the browser's own settings while connected (until 2026-12-16). Until the
// saved connection is read, the listener answers with a Promise, so no request
// goes out before the extension knows whether it is connected.
//
// The saved client's proxy stands in while a connect asks the operator's api
// for its own (standIn, endStandIn; owner 2026-12-18: "just keep using the old
// proxy url until a new one is created. the old one will just fail"). A
// connect from a browser that is not connected, which has to ask the api first
// (bridge/background.ts connectInternal), sets the saved client's proxy before
// the first call, as enable() sets a proxy, bypass list and privacy settings
// included, and the connect's proxy replaces it. Requests through it go out
// while that client lives, and fail once the server has removed it. A connect
// that fails takes it off, so the browser goes back to its own settings, as
// after a Disconnect. It is no connection: getActualProxyState reports no
// proxy while it stands in, so the session, the popup, the device-rpc and the
// health check see none, and the saved connect intent (proxy_enabled) is not
// written. On Chromium, where the setting outlives the background, it is
// written down (proxy_stand_in), so a background that stops mid-connect
// leaves one the next start knows, and releases (restoreProxy). Earlier on
// 2026-12-18 a placeholder proxy held the requests instead (127.0.0.1:2 on
// Chromium, an answer that waited on Firefox); the owner chose the saved
// client's proxy over it the same day.
//
// Taking the proxy off releases the setting (Chromium chrome.proxy.settings.clear;
// on Firefox the listener answers undefined, the browser's own settings): the
// browser goes back to its own proxy settings, a system or corporate proxy
// included, not to "direct". On
// Chromium the setting is the extension's only while the browser says so
// (levelOfControl): another extension can hold it with priority, and policy can
// fix it. The extension never applies its proxy over either.
//
// The browser's privacy settings follow the proxy (utils/privacy-settings.ts,
// owner 2026-12-17): held while the extension's proxy is the browser's, so
// WebRTC goes through the proxy too, and released otherwise. Every enable,
// disable and restore ends by settling them (settlePrivacy), whatever it came
// to, so a failed connect or disconnect leaves them matching the proxy.
import { shouldBypass, chromeBypassList, deviceRpcApiHost } from "./bypass-rules";
import { holdPrivacySettings, releasePrivacySettings } from "./privacy-settings";
import {
	ProxyControlError,
	controlOf,
	isControlRefusal,
	type ProxySettingReading,
} from "./proxy-control";
import type {
	FirefoxGlobal,
	FirefoxProxyAnswer,
	FirefoxProxyApi,
	FirefoxProxyDetails,
	FirefoxProxyInfo,
	FirefoxProxyRequestListener,
} from "../types/firefox-webext";

export interface ProxyConfig {
	host: string;
	port?: number;
	scheme: "http" | "https" | "socks4" | "socks5";
	username?: string;
	password?: string;
}

// "pac" is only ever an older version's multi-IP pool, which the background
// replaces on start (bridge/background.ts migrateLegacyMultiIp)
export type ProxyMode = "fixed" | "pac" | "direct";

export interface ProxyState {
	enabled: boolean;
	mode: ProxyMode;
	config: ProxyConfig | null;
}

const STORAGE_KEYS = {
	ENABLED: "proxy_enabled",
	CONFIG: "proxy_config",
	// Chromium: the saved client's proxy a connect set while it asks for its
	// own (standIn), until a proxy replaces it or it is taken off
	STAND_IN: "proxy_stand_in",
} as const;

// Chromium: whether `proxy`, a setting's singleProxy, is `config`'s. Chromium
// lowercases the host it keeps, and the signed proxy id in it is uppercase.
function isProxyOf(
	proxy: chrome.proxy.ProxyServer | undefined,
	config: ProxyConfig | null | undefined,
): boolean {
	return Boolean(
		proxy &&
			config &&
			proxy.host?.toLowerCase() === config.host.toLowerCase() &&
			proxy.port === config.port,
	);
}

// Chromium: the setting's one proxy, for a fixed_servers value
function singleProxyOf(value: chrome.proxy.ProxyConfig | null | undefined): chrome.proxy.ProxyServer | undefined {
	return value?.mode === "fixed_servers" ? value.rules?.singleProxy : undefined;
}

function getFirefoxProxyApi(): FirefoxProxyApi | null {
	return (globalThis as FirefoxGlobal).browser?.proxy ?? null;
}

function isFirefoxProxyApiAvailable(): boolean {
	return Boolean(getFirefoxProxyApi()?.onRequest);
}

function firefoxProxyType(scheme: ProxyConfig["scheme"]): FirefoxProxyInfo["type"] {
	return scheme === "socks5" ? "socks" : scheme;
}

function lastErrorMessage(): string | null {
	const error = chrome.runtime.lastError;
	return error ? (error.message ?? "proxy settings error") : null;
}

// chrome.proxy.settings.get: what is in effect, and who holds it
function readChromeSetting(): Promise<{ reading: ProxySettingReading; value: chrome.proxy.ProxyConfig | null }> {
	return new Promise((resolve) => {
		chrome.proxy.settings.get({ incognito: false }, (details) => {
			const error = lastErrorMessage();
			if (error) {
				console.error("Error reading proxy settings:", error);
				resolve({ reading: { control: "available", mode: undefined }, value: null });
				return;
			}
			const value = (details?.value ?? null) as chrome.proxy.ProxyConfig | null;
			resolve({
				reading: { control: controlOf(details?.levelOfControl), mode: value?.mode },
				value,
			});
		});
	});
}

// chrome.proxy.settings.clear: the extension's value goes, and the browser's
// own settings (or another extension's) apply again
function clearChromeSetting(): Promise<void> {
	return new Promise((resolve, reject) => {
		chrome.proxy.settings.clear({ scope: "regular" }, () => {
			const error = lastErrorMessage();
			if (error) {
				reject(new Error(error));
				return;
			}
			resolve();
		});
	});
}

class ProxyManager {
	private state: ProxyState = { enabled: false, mode: "direct", config: null };
	// Firefox: the connected proxy, null while disconnected
	private firefoxConfig: ProxyConfig | null = null;
	private firefoxListener: FirefoxProxyRequestListener | null = null;
	// Firefox: set from the top-level registration until the saved connection
	// is read (restoreState) or a connect or disconnect sets it; the listener's
	// answers wait for it
	private firefoxRestoring: Promise<void> | null = null;
	private endFirefoxRestoring: (() => void) | null = null;
	// the saved client's proxy a connect set while it asks for its own
	// (standIn), until a proxy replaces it, a disconnect takes it off, or the
	// connect does (endStandIn)
	private standInConfig: ProxyConfig | null = null;

	/**
	 * Firefox: whether the listener is registered and answers with the proxy
	 * (connected). A registered listener with no proxy answers undefined.
	 */
	isListenerActive(): boolean {
		const firefoxProxyApi = getFirefoxProxyApi();
		if (!firefoxProxyApi?.onRequest || !this.firefoxListener || !this.firefoxConfig) return false;
		try {
			return firefoxProxyApi.onRequest.hasListener(this.firefoxListener);
		} catch {
			return false;
		}
	}

	/**
	 * Firefox: registers the listener, called synchronously from the
	 * background's top level (background/index.ts), before anything awaits.
	 * There it is a persistent listener: Firefox wakes a suspended background
	 * for it, and a restarted background registers it again in its first turn.
	 * Until restoreState has read the saved connection, every answer waits for
	 * it, so a connected browser's requests are never answered by the browser's
	 * own settings while the background starts. No-op off Firefox.
	 */
	registerFirefoxListener(): void {
		const firefoxProxyApi = getFirefoxProxyApi();
		if (!firefoxProxyApi?.onRequest) return;
		if (!this.firefoxRestoring && !this.firefoxConfig) {
			this.firefoxRestoring = new Promise<void>((resolve) => {
				this.endFirefoxRestoring = resolve;
			});
		}
		this.ensureFirefoxListenerRegistered(firefoxProxyApi);
	}

	// the saved connection is known (or a connect or disconnect set it): the
	// answers that waited go out
	private firefoxRestored(): void {
		const end = this.endFirefoxRestoring;
		this.firefoxRestoring = null;
		this.endFirefoxRestoring = null;
		end?.();
	}

	// Adds the listener once. It is never removed and added again: a listener
	// taken off and put back after the background's start is not persistent.
	private ensureFirefoxListenerRegistered(firefoxProxyApi: FirefoxProxyApi): void {
		const onRequest = firefoxProxyApi.onRequest;
		if (!onRequest) return;
		const listener = this.ensureFirefoxListener();
		let registered = false;
		try {
			registered = onRequest.hasListener(listener);
		} catch {
			registered = false;
		}
		if (!registered) {
			onRequest.addListener(listener, { urls: ["<all_urls>"] });
		}
	}

	/** Returns the single-proxy listener, creating it on first use. */
	private ensureFirefoxListener(): FirefoxProxyRequestListener {
		if (this.firefoxListener) return this.firefoxListener;

		this.firefoxListener = (details: FirefoxProxyDetails) => {
			// the background is starting: answer once the saved connection is read
			const restoring = this.firefoxRestoring;
			if (restoring) return restoring.then(() => this.firefoxAnswer(details));
			return this.firefoxAnswer(details);
		};

		return this.firefoxListener;
	}

	/**
	 * The listener's answer. Connected, every request that is not on the bypass
	 * list gets the one proxy and nothing after it: `[proxy, null]`. Firefox fails a proxy that does not answer over to the
	 * next entry, and after the last entry to the browser's own proxy settings
	 * unless the list ends in null (ProxyChannelFilter.sys.mjs
	 * createProxyInfoFromData), so the null keeps a request from leaving by a
	 * system or corporate proxy too. Until 2026-12-16 a kill switch that was
	 * off added { type: "direct" } after the proxy, and the request went out in
	 * the clear after 5 s. Disconnected, undefined: the browser's own settings.
	 */
	private firefoxAnswer(details: FirefoxProxyDetails): FirefoxProxyAnswer {
		const config = this.firefoxConfig;
		if (!config) return undefined;

		// failoverTimeout only says how long Firefox skips a proxy that failed;
		// with no other entry it tries the proxy again
		const proxyInfo: FirefoxProxyInfo = {
			type: firefoxProxyType(config.scheme),
			host: config.host,
			port: config.port,
			failoverTimeout: 5,
		};

		if (config.username) proxyInfo.username = config.username;
		if (config.password) proxyInfo.password = config.password;

		let hostname: string;
		try {
			hostname = new URL(details.url).hostname;
		} catch {
			// a url with no host to check against the bypass list is held too
			return [proxyInfo, null];
		}
		// the operator's services, the local network, and the connected proxy's
		// own device-rpc api host take the browser's own route
		// (utils/bypass-rules.ts). Firefox answers { type: "direct" } with the
		// browser's own proxy settings when it has any.
		const apiHost = deviceRpcApiHost(config.host);
		if (shouldBypass(hostname, apiHost ? [apiHost] : [])) return [{ type: "direct" }];

		return [proxyInfo, null];
	}

	private addFirefoxProxyListener(config: ProxyConfig): void {
		const firefoxProxyApi = getFirefoxProxyApi();
		if (!firefoxProxyApi?.onRequest) return;
		this.firefoxConfig = config;
		// registered at the background's top level already; added here only
		// when it was not (a caller other than the background)
		this.ensureFirefoxListenerRegistered(firefoxProxyApi);
		this.firefoxRestored();
	}

	// Disconnected: the listener stays registered, so it stays persistent, and
	// answers undefined, the browser's own settings, as no listener would.
	private removeFirefoxProxyListener(): void {
		this.firefoxConfig = null;
		this.firefoxRestored();
	}

	/**
	 * Who holds the browser's proxy setting, and the mode in effect. Firefox's
	 * listener is consulted per request, so there the extension holds it while
	 * the listener is in place and answers with the proxy.
	 */
	async readControl(): Promise<ProxySettingReading> {
		if (isFirefoxProxyApiAvailable()) {
			return this.isListenerActive()
				? { control: "ours", mode: "fixed_servers" }
				: { control: "available", mode: undefined };
		}
		return (await readChromeSetting()).reading;
	}

	/**
	 * Query the actual live proxy configuration: the extension's proxy, if it is
	 * the one in effect. Chrome exposes this through chrome.proxy.settings, where
	 * a value another extension or policy holds is not this extension's; Firefox
	 * proxy.onRequest does not expose listener state, so storage + in-memory
	 * state are the source of truth there. The saved client's proxy standing in
	 * while a connect asks for its own (standIn) is no connection: reported as
	 * none.
	 */
	async getActualProxyState(): Promise<ProxyState> {
		if (isFirefoxProxyApiAvailable()) {
			if (this.standInConfig && this.firefoxConfig === this.standInConfig) {
				return { enabled: false, mode: "direct", config: null };
			}
			return new Promise((resolve) => {
				chrome.storage.local.get(
					[STORAGE_KEYS.ENABLED, STORAGE_KEYS.CONFIG],
					(result) => {
						// Check in-memory fixed config or storage fixed config
						if (this.firefoxConfig) {
							resolve({ enabled: true, mode: "fixed", config: this.firefoxConfig });
							return;
						}

						const stored = result[STORAGE_KEYS.CONFIG] as ProxyConfig | undefined;
						if (result[STORAGE_KEYS.ENABLED] && stored) {
							resolve({ enabled: true, mode: "fixed", config: stored });
							return;
						}

						resolve({ enabled: false, mode: "direct", config: null });
					},
				);
			});
		}

		const { reading, value } = await readChromeSetting();
		// another extension's proxy, or policy's, is not this extension's to report
		// or to check: the browser does not send through this extension's proxy
		if (reading.control !== "ours" || !value) {
			return { enabled: false, mode: "direct", config: null };
		}

		if (value.mode === "fixed_servers" && value.rules?.singleProxy) {
			const proxy = value.rules.singleProxy;
			const result = await chrome.storage.local.get([STORAGE_KEYS.CONFIG, STORAGE_KEYS.STAND_IN]);
			// a stand-in this background set, or one a background that stopped
			// mid-connect left (restoreProxy releases it)
			if (
				isProxyOf(proxy, this.standInConfig) ||
				isProxyOf(proxy, result[STORAGE_KEYS.STAND_IN] as ProxyConfig | undefined)
			) {
				return { enabled: false, mode: "direct", config: null };
			}
			const proxyConfig: ProxyConfig = {
				host: proxy.host ?? "",
				port: proxy.port,
				scheme: (proxy.scheme ?? "https") as ProxyConfig["scheme"],
			};
			const stored = result[STORAGE_KEYS.CONFIG] as ProxyConfig | undefined;
			if (stored?.username) proxyConfig.username = stored.username;
			if (stored?.password) proxyConfig.password = stored.password;
			return { enabled: true, mode: "fixed", config: proxyConfig };
		}
		if (value.mode === "pac_script") {
			return { enabled: true, mode: "pac", config: null };
		}
		return { enabled: false, mode: "direct", config: null };
	}

	/**
	 * Enable the VPN proxy with the given configuration. On Chromium it throws a
	 * ProxyControlError, and leaves nothing of its own set, when the browser
	 * keeps the setting from this extension (another extension holds it, or
	 * policy).
	 */
	async enable(config: ProxyConfig): Promise<void> {
		try {
			await this.enableProxy(config);
		} finally {
			await this.settlePrivacy();
		}
	}

	private async enableProxy(config: ProxyConfig): Promise<void> {
		if (isFirefoxProxyApiAvailable()) {
			this.addFirefoxProxyListener(config);
			this.standInConfig = null;
			this.state = { enabled: true, mode: "fixed", config };
			chrome.storage.local.set({
				[STORAGE_KEYS.ENABLED]: true,
				[STORAGE_KEYS.CONFIG]: config,
			});
			return;
		}

		await this.setChromeProxy(config);

		// a stand-in it replaced is over (one it did not replace stays, for the
		// connect to take off: endStandIn)
		await this.forgetStandIn();
		this.state = { enabled: true, mode: "fixed", config };
		chrome.storage.local.set({
			[STORAGE_KEYS.ENABLED]: true,
			[STORAGE_KEYS.CONFIG]: config,
		});
	}

	// Chromium: sets `config` as the browser's one proxy, with the bypass list.
	// Throws a ProxyControlError, leaving nothing of its own set, when the
	// browser keeps the setting from this extension, and throws when the browser
	// does not take the value (the value before it stays then).
	private async setChromeProxy(config: ProxyConfig): Promise<void> {
		const before = (await readChromeSetting()).reading;
		if (isControlRefusal(before.control)) {
			throw new ProxyControlError(before.control);
		}

		const chromeProxyConfig: chrome.proxy.ProxyConfig = {
			mode: "fixed_servers",
			rules: {
				singleProxy: {
					scheme: config.scheme,
					host: config.host,
					port: config.port,
				},
				bypassList: chromeBypassList(
					[deviceRpcApiHost(config.host)].filter((h): h is string => h !== null),
				),
			},
		};

		await new Promise<void>((resolve, reject) => {
			chrome.proxy.settings.set({ value: chromeProxyConfig, scope: "regular" }, () => {
				const error = lastErrorMessage();
				if (error) {
					reject(new Error(error));
					return;
				}
				resolve();
			});
		});

		// The browser applies a value only while nothing with priority holds the
		// setting. One that took it in the meantime would leave this value under
		// its own, to come back when it goes: take it off again.
		const after = (await readChromeSetting()).reading;
		if (after.control !== "ours") {
			await clearChromeSetting().catch(() => {});
			throw new ProxyControlError(isControlRefusal(after.control) ? after.control : "other_extension");
		}
	}

	/**
	 * Takes the VPN proxy off and releases the browser's proxy setting, so the
	 * browser's own settings apply again (a system or corporate proxy, or
	 * direct), rather than overriding them with "direct".
	 */
	async disable(): Promise<void> {
		try {
			await this.disableProxy();
		} finally {
			await this.settlePrivacy();
		}
	}

	private async disableProxy(): Promise<void> {
		if (isFirefoxProxyApiAvailable()) {
			// Firefox: the extension sets no proxy setting, so a listener that
			// answers undefined (the browser's own settings) is the release
			this.removeFirefoxProxyListener();
			this.standInConfig = null;
			this.state = { enabled: false, mode: "direct", config: null };
			chrome.storage.local.set({
				[STORAGE_KEYS.ENABLED]: false,
				[STORAGE_KEYS.CONFIG]: null,
			});
			return;
		}

		await clearChromeSetting();
		await this.forgetStandIn();
		this.state = { enabled: false, mode: "direct", config: null };
		chrome.storage.local.set({
			[STORAGE_KEYS.ENABLED]: false,
			[STORAGE_KEYS.CONFIG]: null,
		});
	}

	/**
	 * Sets `config`, the saved client's proxy, while a connect from a browser
	 * that is not connected asks the operator's api for its own
	 * (bridge/background.ts connectInternal), until enable() replaces it or
	 * endStandIn() takes it off. It is set as enable() sets a proxy, with the
	 * bypass list, and the privacy settings are held with it; nothing else
	 * changes. It is no connection: getActualProxyState reports none, and the
	 * saved connect intent stays as it was. On Chromium it throws a
	 * ProxyControlError, and leaves nothing of its own set, when the browser
	 * keeps the setting from this extension, and throws when the browser does
	 * not take the value.
	 */
	async standIn(config: ProxyConfig): Promise<void> {
		try {
			await this.standInProxy(config);
		} finally {
			await this.settlePrivacy();
		}
	}

	private async standInProxy(config: ProxyConfig): Promise<void> {
		if (isFirefoxProxyApiAvailable()) {
			this.addFirefoxProxyListener(config);
			this.standInConfig = config;
			return;
		}

		// written down before it is set, so a background that stops once it is
		// set leaves one its next start knows (restoreProxy)
		await chrome.storage.local.set({ [STORAGE_KEYS.STAND_IN]: config });
		this.standInConfig = config;
		try {
			await this.setChromeProxy(config);
		} catch (err) {
			// the browser was not connected, so nothing of the extension's own
			// was in effect before it: nothing of it stays
			await clearChromeSetting().catch(() => {});
			await this.forgetStandIn();
			throw err;
		}
	}

	/**
	 * Takes off a stand-in no proxy replaced (the connect failed): the browser
	 * goes back to its own settings, as after a Disconnect. Leaves a proxy that
	 * replaced it, and the saved connect intent, as they are. Then settles the
	 * privacy settings. Never throws.
	 */
	async endStandIn(): Promise<void> {
		try {
			if (!this.standInConfig) return;
			if (isFirefoxProxyApiAvailable()) {
				// as a disconnect: the listener answers undefined
				this.standInConfig = null;
				this.firefoxConfig = null;
				return;
			}
			await clearChromeSetting();
			await this.forgetStandIn();
		} catch (err) {
			console.error("Failed to take the saved client's proxy off:", err);
		} finally {
			await this.settlePrivacy();
		}
	}

	// Chromium: no stand-in from here on, in memory or written down. Never
	// throws: a record left behind stands for no value of the extension's but
	// its own, which the next enable or start removes.
	private async forgetStandIn(): Promise<void> {
		this.standInConfig = null;
		try {
			await chrome.storage.local.remove(STORAGE_KEYS.STAND_IN);
		} catch (err) {
			console.error("Failed to forget the saved client's stand-in:", err);
		}
	}

	/** Atomically swap to a new proxy config without transitioning through direct. */
	async swap(config: ProxyConfig): Promise<void> {
		return this.enable(config);
	}

	/** Return the cached proxy state. For live state use getActualProxyState(). */
	getState(): ProxyState {
		return { ...this.state };
	}

	/** Sync the internal cache from an externally-queried state object. */
	syncState(state: ProxyState): void {
		this.state = { ...state };
	}

	/**
	 * Restore saved intent without turning an observation/application failure
	 * into a disconnect. Never applies the saved proxy over another extension's
	 * (one with priority, or one that yields to this extension) or over policy:
	 * the saved intent stays for a later start. Then settles the privacy
	 * settings: held for a proxy that is set (an older version's connection
	 * included, which never held them), released for none (a background that
	 * stopped before it released them).
	 */
	async restoreState(): Promise<void> {
		try {
			await this.restoreProxy();
		} finally {
			await this.settlePrivacy();
		}
	}

	// The privacy settings, to match the proxy as it stands: held while the
	// extension's proxy is the browser's, released otherwise. A Chromium proxy
	// setting that could not be read leaves them as they are, so a read that
	// fails while connected never lets WebRTC go; the next settle decides.
	// Never throws.
	private async settlePrivacy(): Promise<void> {
		let connected: boolean;
		try {
			if (isFirefoxProxyApiAvailable()) {
				connected = this.firefoxConfig !== null;
			} else {
				const { reading, value } = await readChromeSetting();
				// readChromeSetting answers no mode for a read that failed
				if (reading.mode === undefined) return;
				connected =
					reading.control === "ours" && (value?.mode === "fixed_servers" || value?.mode === "pac_script");
			}
		} catch (err) {
			console.error("Failed to read the proxy setting for the privacy settings:", err);
			return;
		}
		await (connected ? holdPrivacySettings() : releasePrivacySettings());
	}

	private async restoreProxy(): Promise<void> {
		if (isFirefoxProxyApiAvailable()) {
			// the answers the top-level listener held go out once the saved
			// connection is read, whatever it says (registerFirefoxListener)
			try {
				const result = await chrome.storage.local.get([
					STORAGE_KEYS.ENABLED,
					STORAGE_KEYS.CONFIG,
					"multi_ip_slots",
				]);

				// An older version's pool: its saved fixed config, if any, is stale, so
				// nothing is restored, and the background replaces the pool with the
				// install's one client (bridge/background.ts migrateLegacyMultiIp)
				if (result["multi_ip_slots"] !== undefined) {
					return;
				}

				const stored = result[STORAGE_KEYS.CONFIG] as ProxyConfig | undefined;
				if (result[STORAGE_KEYS.ENABLED] && stored) {
					try {
						await this.enableProxy(stored);
					} catch {
						throw new Error("Failed to restore saved Firefox proxy config");
					}
				}
			} finally {
				this.firefoxRestored();
			}
			return;
		}

		const { reading, value } = await readChromeSetting();
		// a connect under way has the saved client's proxy standing in (standIn):
		// the connect replaces it or takes it off
		if (this.standInConfig && reading.control === "ours" && isProxyOf(singleProxyOf(value), this.standInConfig)) {
			return;
		}
		// reports no proxy for a stand-in a background that stopped mid-connect
		// left, which is released below, or the saved proxy applied over it
		const actualState = await this.getActualProxyState();
		if (actualState.enabled) {
			this.state = actualState;
			return;
		}

		const result = await chrome.storage.local.get([STORAGE_KEYS.ENABLED, STORAGE_KEYS.CONFIG]);
		const intended = Boolean(result[STORAGE_KEYS.ENABLED] && result[STORAGE_KEYS.CONFIG]);

		if (reading.control === "ours") {
			// This extension's value is in effect but is no proxy: an older
			// version's disconnect set "direct" rather than releasing the setting,
			// or a background stopped while the saved client's proxy stood in for
			// a connect that never ended. Released, so the browser has its own
			// settings, as before that connect, unless the saved intent applies
			// the proxy over it below.
			if (!intended) {
				await clearChromeSetting().catch((err) => {
					console.error("Failed to release the proxy setting:", err);
				});
				await this.forgetStandIn();
				return;
			}
		} else if (reading.control !== "available" || reading.mode !== "system") {
			// another extension's proxy, or policy: never applied over
			return;
		}

		if (intended) {
			try {
				await this.enableProxy(result[STORAGE_KEYS.CONFIG] as ProxyConfig);
			} catch {
				throw new Error("Failed to restore saved proxy config");
			}
		}
	}
}

export const proxyManager = new ProxyManager();
