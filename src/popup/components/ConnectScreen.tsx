import React, { useCallback, useEffect, useRef, useState } from "react";
import { Screen } from "./Screen";
import { IpInfoBanner } from "./IpInfoBanner";
import { OutOfDataNotice } from "./OutOfDataNotice";
import { ClientLimitNotice } from "./ClientLimitNotice";
import { LowDataBanner, ProEndingBanner } from "./DataPlanBanners";
import { HostedProxiesGraceNotice } from "./HostedProxiesNotice";
import { ProStepScreen } from "./ProStepScreen";
import { TurnOnAlertsButton } from "./TurnOnAlerts";
import {
	MenuItem,
	UrButton,
	UrIconHamburger,
	UrIconNetworkInstability,
	UrIconSpinner,
	UrInput,
	UrLocationListItem,
	UrMenu,
	UrMenuButton,
	UrSelectedLocation,
	UrText,
} from "@urnetwork/elements/react";
import { useNavigate } from "react-router-dom";
import { getMessage, locationDisplayName } from "@/utils/i18n";
import type { ConnectLocation } from "@/utils/sdk-types";
import { connectLocationKey, handedLocation, handedLocationId } from "@/utils/connect-location-key";
import { STORAGE_KEY_SELECTED_LOCATION, storedSelectedLocation } from "@/utils/selected-location";
import { chromeStorageAdapter } from "@/utils/storage-adapter";
import { forgetSignIn } from "@/utils/network-credential";
import { useSignIn } from "@/utils/use-sign-in";
import { fetchIpInfo, type IpInfo } from "@/utils/ip-info";
import { REACHABLE, addressChanged, reachabilityAfterIpCheck, reachabilityAtStatus } from "@/utils/ip-reachability";
import { useConnectionManager } from "@/utils/use-connection-manager";
import { useNetworkRetry } from "@/utils/use-network-retry";
import { useAlertsPermission } from "@/utils/use-alerts-permission";
import { useWebRtcProtection } from "@/utils/use-webrtc-protection";
import { useHostedProxies } from "@/utils/use-hosted-proxies";
import { useDataPlanAlerts, useDataPlanAlertsSetting, useOutOfDataOffer } from "@/utils/use-data-plan-alerts";
import { outOfBalanceTitle } from "@/utils/out-of-balance";
import { useProviderListEnhanced, type RegionGroup } from "@/utils/use-provider-list-enhanced";
import {
	getGeoSyncEnabled,
	getGeoSyncPosition,
	setGeoSyncEnabled as persistGeoSyncEnabled,
} from "@/utils/geo-sync";
import { toggleSetting, type SettingToggleState } from "@/utils/setting-toggle";
import type { ProxyView } from "@/utils/proxy-control";
import {
	STORAGE_KEY_GEO_ENABLED,
	STORAGE_KEY_GEO_POSITION,
	type GeoSyncPosition,
} from "@/content/geo-protocol";

// a stored setting not read yet
const UNREAD: SettingToggleState = { value: null, saving: false, failed: false };

function locationKey(location?: ConnectLocation): string {
	if (!location) return "best-available-provider";
	if (location.country_code) return location.country_code;
	if (location.connect_location_id?.location_id)
		return location.connect_location_id.location_id;
	return location.name ?? "";
}

// A React key unique within a list. locationKey is the color/flag key and is
// shared by every location in a country.
function listKey(location: ConnectLocation): string {
	const id = location.connect_location_id;
	return id?.location_id ?? id?.location_group_id ?? id?.client_id ?? location.name ?? "";
}

export const ConnectScreen: React.FC = () => {
	const { tokenHeld } = useSignIn();
	const navigate = useNavigate();
	const {
		status,
		error: connectionError,
		signInRequired,
		outOfBalance,
		clientLimit,
		blocked,
		connect,
		disconnect,
		endSession,
		reattach,
		onProxyChange,
	} = useConnectionManager();

	const {
		query,
		setQuery,
		filteredLocations,
		error: loadingLocationsError,
		loading: locationsLoading,
		retry,
	} = useProviderListEnhanced();

	// The out-of-data notification's permission is optional, and Turn on alerts
	// is how the user grants it (utils/alerts-permission.ts): offered while the
	// browser can be asked and has not granted it, also after a refusal, and
	// again after the user took it back
	const {
		permission: alertsPermission,
		requesting: alertsRequesting,
		turnOn: turnOnAlerts,
	} = useAlertsPermission();

	// The low-data and Pro-ending banners (utils/data-plan-alerts.ts), read when
	// the popup opens, and the switch for their notifications
	const dataPlanAlerts = useDataPlanAlerts();
	const { setting: dataPlanAlertsSetting, toggle: handleDataPlanAlertsToggle } = useDataPlanAlertsSetting();
	// a free account out of data is offered Pro first: the welcome offer, issued
	// now if the network never had one, else the regular trial
	// (utils/out-of-data-offer.ts)
	const outOfDataOffer = useOutOfDataOffer(outOfBalance?.plan === "free");

	// Hosted proxies as a part of Pro (utils/hosted-proxies.ts): the Pro step
	// takes the place of this screen, right after a sign-in and for a user who
	// is signed in alike. Not while the extension's proxy is set, or its value
	// waits under another extension's: the popup shows that, with Disconnect,
	// and the small notice's Get Pro opens the step. While the background has
	// not said how the proxy stands, only the server's refusal is shown. Without
	// the token the plan can't be read, so a payment could not end the step:
	// Connect stays then, and asks for the sign-in.
	const {
		view: hostedProxies,
		settling,
		opened: proStepOpened,
		closeGrace,
		skip: skipProStep,
		open: openProStep,
		refused: connectRefusedForPro,
		pay: payForPro,
		notPaid,
	} = useHostedProxies();
	const proxyOff = status === "idle" || status === "error" || (status === "blocked" && blocked?.intent !== true);
	const showsProStep =
		hostedProxies.step.step !== "" &&
		(proStepOpened ||
			(tokenHeld &&
				(proxyOff || (hostedProxies.proRequired && (status === "loading" || status === "connecting")))));

	// what WebRTC is held to while the extension's proxy is set: connected,
	// waiting for a provider, out of data, or at the device limit
	const webRtcProtection = useWebRtcProtection(
		status === "connected" || status === "waiting" || status === "out_of_balance" || status === "client_limit",
	);

	const [selectedLocation, setSelectedLocation] =
		useState<ConnectLocation | null>(null);
	// a location the user picked, or an app moved the device to, since the popup
	// opened: newer than the stored one, whose reading may still be out
	const locationChangedRef = useRef(false);
	const [isLoggingOut, setIsLoggingOut] = useState(false);
	// the popup's own sign that the set proxy carries nothing (utils/ip-reachability.ts)
	const [reachability, setReachability] = useState(REACHABLE);
	// ── location sync (geolocation override) ─────────────────────────────────
	// Opt-in, off by default. Both pieces of state live in chrome.storage.local
	// so the content scripts read them directly (see content/geo-config.ts) —
	// this screen only mirrors them. Unread until read: the toggle shows
	// neither state before then.
	const [geoSync, setGeoSync] = useState<SettingToggleState>(UNREAD);
	const [geoPosition, setGeoPosition] = useState<GeoSyncPosition | null>(null);

	// how often each was changed: a change while a read is out is newer than
	// the read's answer
	const geoChangesRef = useRef({ enabled: 0, position: 0 });

	const readGeoSync = useCallback(async () => {
		const asked = { ...geoChangesRef.current };
		const [enabled, position] = await Promise.all([getGeoSyncEnabled(), getGeoSyncPosition()]);
		const changes = geoChangesRef.current;
		if (changes.enabled === asked.enabled) setGeoSync((state) => ({ ...state, value: enabled }));
		if (changes.position === asked.position) setGeoPosition(position);
	}, []);

	useEffect(() => {
		void readGeoSync();
		const onStorageChanged = (
			changes: Record<string, chrome.storage.StorageChange>,
			area: string,
		) => {
			if (area !== "local") return;
			if (changes[STORAGE_KEY_GEO_ENABLED]) {
				geoChangesRef.current.enabled++;
				const enabled = changes[STORAGE_KEY_GEO_ENABLED].newValue === true;
				setGeoSync((state) => (state.saving ? state : { ...state, value: enabled }));
			}
			if (changes[STORAGE_KEY_GEO_POSITION]) {
				geoChangesRef.current.position++;
				const next = changes[STORAGE_KEY_GEO_POSITION].newValue;
				setGeoPosition(next && typeof next === "object" ? (next as GeoSyncPosition) : null);
			}
		};
		chrome.storage.onChanged.addListener(onStorageChanged);
		return () => chrome.storage.onChanged.removeListener(onStorageChanged);
	}, [readGeoSync]);

	const handleGeoSyncToggle = useCallback(() => {
		if (geoSync.value === null || geoSync.saving) return;
		geoChangesRef.current.enabled++;
		if (geoSync.value) setGeoPosition(null);
		void toggleSetting(
			geoSync,
			async (enabled) => {
				await persistGeoSyncEnabled(enabled);
				return true;
			},
			setGeoSync,
		).then(async (done) => {
			if (!done.failed) return;
			// a failed save may have stored part of the change: show what is stored
			await readGeoSync();
		});
	}, [geoSync, readGeoSync]);

	useEffect(() => {
		onProxyChange(() => {});
	}, [onProxyChange]);

	// ── IP info ──────────────────────────────────────────────────────────────
	const [ipInfo, setIpInfo] = useState<IpInfo | null>(null);
	const [ipInfoLoading, setIpInfoLoading] = useState(true);
	const [ipInfoError, setIpInfoError] = useState(false);
	const ipPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

	const statusRef = useRef(status);
	useEffect(() => { statusRef.current = status; }, [status]);
	// the newest ip check: an older one that answers late says nothing
	const ipCheckRef = useRef(0);

	const refreshIpInfo = useCallback(async (changed = false) => {
		const check = ++ipCheckRef.current;
		try {
			const info = await fetchIpInfo(changed);
			if (check !== ipCheckRef.current) return;
			setIpInfo(info);
			setIpInfoError(false);
			setReachability((state) => reachabilityAfterIpCheck(state, statusRef.current, info.connectedToNetwork));
		} catch {
			if (check !== ipCheckRef.current) return;
			setIpInfoError(true);
		}
		setIpInfoLoading(false);
	}, []);

	useEffect(() => {
		// refreshIpInfo sets state only after its fetch answers
		// eslint-disable-next-line react-hooks/set-state-in-effect
		refreshIpInfo();
		ipPollRef.current = setInterval(() => refreshIpInfo(), 15_000);
		return () => { if (ipPollRef.current !== null) clearInterval(ipPollRef.current); };
	}, [refreshIpInfo]);

	// the address of another connection goes, and is read again
	const ipStatusRef = useRef(status);
	useEffect(() => {
		const changed = addressChanged(ipStatusRef.current, status);
		ipStatusRef.current = status;
		if (changed) {
			// eslint-disable-next-line react-hooks/set-state-in-effect
			setIpInfo(null);
			setIpInfoLoading(true);
		}
		if (changed || status === "connected" || status === "idle") refreshIpInfo(changed);
	}, [status, refreshIpInfo]);

	useEffect(() => {
		if (loadingLocationsError && (status === "connected" || status === "idle")) retry();
	}, [status, loadingLocationsError, retry]);

	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setReachability((state) => reachabilityAtStatus(state, status));
	}, [status]);

	// ── load persisted state on mount ────────────────────────────────────────
	useEffect(() => {
		let cancelled = false;
		async function init() {
			let view: ProxyView | null = null;
			try {
				// Clear stale connection_mode key from older versions
				chrome.storage.local.remove("connection_mode");

				const [vpnResponse, storedLocation] = await Promise.all([
					chrome.runtime.sendMessage({ type: "GET_VPN_STATE" }),
					storedSelectedLocation().catch(() => undefined),
				]);
				if (cancelled) return;
				if (storedLocation && !locationChangedRef.current) setSelectedLocation(storedLocation);
				const answer = vpnResponse as { success?: boolean; state?: { enabled?: boolean }; view?: ProxyView } | undefined;
				// an older background answers without a view
				view = answer?.view ?? (answer?.success
					? { enabled: Boolean(answer.state?.enabled), control: "available", intent: Boolean(answer.state?.enabled) }
					: null);
			} catch (err) {
				if (!cancelled) console.error("Failed to load initial state:", err);
			}
			if (cancelled) return;
			// shows what the health check last reported, not a fresh Connected;
			// a background that did not answer leaves the popup at Disconnected
			await reattach(view);
		}
		init();
		return () => { cancelled = true; };
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// ── refresh selected location provider count ─────────────────────────────
	useEffect(() => {
		if (!selectedLocation) return;
		const all: ConnectLocation[] = [
			...(filteredLocations.best_matches ?? []),
			...(filteredLocations.countries ?? []),
			...(filteredLocations.cities ?? []),
			...(filteredLocations.devices ?? []),
			...(filteredLocations.promoted ?? []),
			...(filteredLocations.regions ?? []),
		];
		const selectedKey = connectLocationKey(selectedLocation);
		const refreshed = all.find((loc) => connectLocationKey(loc) === selectedKey);
		if (refreshed && refreshed.provider_count !== selectedLocation.provider_count) {
			// eslint-disable-next-line react-hooks/set-state-in-effect
			setSelectedLocation(refreshed);
		}
	}, [filteredLocations]); // eslint-disable-line react-hooks/exhaustive-deps

	// ── connect / disconnect ─────────────────────────────────────────────────
	const handleConnect = useCallback(
		async (location?: ConnectLocation) => {
			const result = await connect(location);
			if (result === "pro_required") connectRefusedForPro();
			return result;
		},
		[connect, connectRefusedForPro],
	);

	// A failed connect tries again by itself when the network changes, as
	// Retry does (utils/network-retry.ts). The user's own Retry starts the
	// count over.
	const connectFailed = status === "error" && connectionError !== null && !signInRequired && !showsProStep;
	// a connect that needs a new sign-in, until there is one
	const askSignIn = signInRequired && !tokenHeld;
	const networkRetry = useNetworkRetry(connectFailed, status === "connected", () => {
		void handleConnect(selectedLocation ?? undefined);
	});

	const handleDisconnect = useCallback(async () => {
		await disconnect();
	}, [disconnect]);

	// ── location selection ────────────────────────────────────────────────────

	// stores the displayed pick (the background reads it on an older version's
	// upgrade, utils/selected-location.ts)
	const showLocation = useCallback(async (location: ConnectLocation | null) => {
		locationChangedRef.current = true;
		setSelectedLocation(location);
		if (location) {
			await chromeStorageAdapter.setItem(STORAGE_KEY_SELECTED_LOCATION, JSON.stringify(location));
		} else {
			await chromeStorageAdapter.removeItem(STORAGE_KEY_SELECTED_LOCATION);
		}
	}, []);

	// Apply a location change. When already connected, try to delegate the change
	// to an attached ur.io app's DeviceRemote (device-rpc → the hosted device
	// re-routes with NO proxy reconnect, and every attached surface gets
	// connectLocationChange). If no app is attached (or delegation fails), fall
	// back to the normal connect/swap. When idle, just connect here. A connect
	// that fails with the previous proxy still set leaves the browser where it
	// was, so the card goes back to the location it was connected at.
	const applyLocationChange = useCallback(
		async (location: ConnectLocation | null) => {
			const previous = selectedLocation;
			await showLocation(location);

			const isConnected =
				status === "connected" ||
				status === "waiting" ||
				status === "out_of_balance" ||
				status === "client_limit";

			if (isConnected) {
				try {
					const res = await chrome.runtime.sendMessage({
						type: "CHANGE_LOCATION",
						locationId: handedLocationId(location),
						name: location?.name,
					});
					if (res?.success && res.delegated) {
						return; // an app applied it over the device-rpc — no reconnect
					}
				} catch {
					// no receiver / delegation failed — fall through to reconnect
				}
			}
			// kept: the connect failed with the previous proxy still set; skipped:
			// another connect was in progress (Connecting lasts until its first
			// check ends), so this pick never applied; pro_required: refused, and
			// an upgrade connects again where the browser was
			const result = await handleConnect(location ?? undefined);
			if (result === "kept" || result === "skipped" || result === "pro_required") {
				await showLocation(previous);
			}
		},
		[status, selectedLocation, showLocation, handleConnect],
	);

	const selectLocation = useCallback(
		(location: ConnectLocation) => applyLocationChange(location),
		[applyLocationChange],
	);

	const selectBestAvailable = useCallback(
		() => applyLocationChange(null),
		[applyLocationChange],
	);

	// Reflect an app-initiated location change (scenario 2) while the popup is
	// open: the background broadcasts LOCATION_UPDATED after the app re-routed
	// the hosted device. Just update the displayed location — no reconnect.
	useEffect(() => {
		const onMessage = (msg: { type?: string; locationId?: string | null; name?: string }) => {
			if (msg?.type !== "LOCATION_UPDATED") return;
			locationChangedRef.current = true;
			setSelectedLocation(
				msg.locationId
					? ({ ...handedLocation(msg.locationId), ...(msg.name ? { name: msg.name } : {}) } as ConnectLocation)
					: null,
			);
		};
		chrome.runtime.onMessage.addListener(onMessage);
		return () => chrome.runtime.onMessage.removeListener(onMessage);
	}, []);

	// The sign-in screen (AppRoutes.tsx). While the proxy carries nothing, SSO's
	// page can't load, so the browser is disconnected first, as the button's
	// note says.
	const handleSignInAgain = useCallback(async () => {
		if (status === "waiting" || status === "out_of_balance" || status === "client_limit") {
			await disconnect();
		}
		navigate("/sign-in");
	}, [status, disconnect, navigate]);

	// ── logout ───────────────────────────────────────────────────────────────
	const handleLogout = useCallback(async () => {
		setIsLoggingOut(true);
		// the install's hosted proxy client belongs to the network logging out,
		// connected or not: the background takes the proxy off, removes it, and
		// forgets the sign-in
		await endSession();
		// also when the background did not answer
		await chromeStorageAdapter.removeItem(STORAGE_KEY_SELECTED_LOCATION);
		await forgetSignIn();
		setIsLoggingOut(false);
	}, [endSession]);

	// ── render ───────────────────────────────────────────────────────────────
	if (isLoggingOut) {
		return (
			<Screen>
				<div className="flex w-full h-full items-center justify-center">
					<UrIconSpinner />
				</div>
			</Screen>
		);
	}

	if (showsProStep) {
		return (
			<ProStepScreen
				view={hostedProxies}
				onPay={payForPro}
				onNotPaid={notPaid}
				onNotNow={skipProStep}
				onSignOut={handleLogout}
			/>
		);
	}

	// also until the first word on a network that just signed in: the Pro step
	// may take Connect's place (utils/use-hosted-proxies.ts, a few seconds at most)
	const isLoading = status === "loading" || (settling && status === "idle");
	const isActive = status === "connected";
	// until the first health check after a connect ends (utils/proxy-health.ts
	// checkAfterConnect)
	const isConnecting = status === "connecting";
	// a proxy that is set and does not answer: the first check after a connect
	// found no answer in time, or the checks found it unreachable. It stays set
	// and holds the browser's traffic (owner rule 2026-12-16), so the popup says the browser is waiting for a provider and
	// why pages don't load; the checks go on, and Disconnect is the user's
	const isWaiting = status === "waiting";
	// out of data the proxy stays set, as for any failure
	// (utils/out-of-balance.ts); Disconnect is the user's
	const isOutOfBalance = status === "out_of_balance";
	// the network's device limit holds the proxy off (utils/proxy-health.ts):
	// the proxy stays set, as for any failure, and the device-limit notice says
	// why pages don't load; Disconnect is the user's
	const isClientLimit = status === "client_limit";
	// the proxy is set and carries nothing
	const isHeld = isWaiting || isOutOfBalance || isClientLimit;
	const isBlocked = status === "blocked";
	// the browser is set to the extension's proxy, so Disconnect takes it off;
	// another extension holding the setting over the extension's own value is
	// ended by a Disconnect too
	const showsDisconnect =
		isActive ||
		isWaiting ||
		isOutOfBalance ||
		isClientLimit ||
		isConnecting ||
		(isBlocked && blocked?.intent === true);
	// a connect failed while the previous proxy stayed set: a location change
	// that did not happen
	const keptProxyError = (isActive || isWaiting || isOutOfBalance || isClientLimit) && connectionError !== null;
	// Waiting, the previous proxy may not carry the browser anywhere (its client
	// may even be gone: bridge/background.ts leaveGivenBackProxy), so the popup
	// does not say the browser is still connected at the previous location: the
	// waiting note says what holds
	const keptLocationNote = keptProxyError && !isWaiting && !isClientLimit;
	// While the extension's proxy is set, WebRTC is held to it
	// (utils/privacy-settings.ts). When another extension or policy keeps the
	// browser's WebRTC setting, or the browser has none, the popup says that
	// sites can still see the real IP address through WebRTC.
	const webRtcNotHeld = webRtcProtection !== null && webRtcProtection !== "protected";
	const webRtcOtherExtension = webRtcProtection === "other_extension";

	// out of data, the alert's own title, as every app's (SPEC.md P17): never
	// "Insufficient balance"
	const statusLabel = isLoading
		? " "
		: isActive
			? getMessage("connected")
			: isConnecting
				? getMessage("site_app_connecting")
				: isWaiting
					? getMessage("conn_finding_providers")
					: isOutOfBalance
						? outOfBalanceTitle(getMessage, outOfBalance?.plan === "pro")
						: isClientLimit
							? getMessage("client_limit_reached")
							: isBlocked
							? getMessage(
									blocked?.control === "policy"
										? "extension_status_proxy_policy"
										: "extension_status_other_extension",
								)
							: getMessage("disconnected");

	// The note under the location sync toggle: the resting line describes the
	// rule (oldest connected provider = the most stable one), and the two live
	// states replace it once the toggle is on.
	const geoSyncNote = (() => {
		if (!geoSync.value) return getMessage("use_most_stable_provider");
		if (!geoPosition) return getMessage("mock_location_waiting_for_provider");
		const place =
			geoPosition.label || `${geoPosition.lat.toFixed(3)}, ${geoPosition.lon.toFixed(3)}`;
		const template = getMessage("mock_location_active");
		return template ? template.replace("{location}", place) : place;
	})();

	// Turn on alerts, while the browser can be asked and has not granted it: in
	// the out-of-data alert while that shows, under the settings toggles otherwise
	const turnOnAlertsButton =
		alertsPermission === "not_granted" ? (
			<TurnOnAlertsButton onClick={turnOnAlerts} requesting={alertsRequesting} />
		) : null;

	return (
		<Screen>
			{/* ── Left Panel: Connection Controls ── */}
			<div className="w-[280px] shrink-0 h-full flex flex-col" style={{ background: "var(--color-surface-1)" }}>
				{/* Header with menu */}
				<div className="flex items-center justify-between px-5 pt-4 pb-2">
					<span className="text-sm font-semibold tracking-wide opacity-60 uppercase">URnetwork</span>
					<UrMenu>
						<UrMenuButton>
							<UrIconHamburger className="size-5 opacity-60 hover:opacity-100 transition-opacity" />
						</UrMenuButton>
						<MenuItem className="text-left" onMenuItemClick={() => navigate("/burner")}>
							<UrText>Burner</UrText>
						</MenuItem>
						<MenuItem className="text-left" onMenuItemClick={() => navigate("/licenses")}>
							<UrText>{getMessage("licenses")}</UrText>
						</MenuItem>
						{!tokenHeld && !isHeld && (
							<MenuItem className="text-left" onMenuItemClick={handleSignInAgain}>
								<UrText>{getMessage("sign_in")}</UrText>
							</MenuItem>
						)}
						<MenuItem className="text-left" onMenuItemClick={handleLogout}>
							<UrText>{getMessage("sign_out")}</UrText>
						</MenuItem>
					</UrMenu>
				</div>

				{/* IP Info */}
				<div className="px-4 mb-3">
					<IpInfoBanner ipInfo={ipInfo} loading={ipInfoLoading} error={ipInfoError} />
				</div>

				{/* Selected location card */}
				<div className="px-4 mb-3">
					<div className="rounded-xl p-3" style={{ background: "var(--color-surface-2)" }}>
						{selectedLocation ? (
							<UrSelectedLocation
								key={locationKey(selectedLocation)}
								locationKey={locationKey(selectedLocation)}
								name={locationDisplayName(selectedLocation)}
								providerCount={selectedLocation.provider_count}
								strongPrivacy={selectedLocation.strong_privacy}
								unstable={!selectedLocation.stable}
							/>
						) : (
							<UrSelectedLocation locationKey="best-available-provider" />
						)}
					</div>
				</div>

				{/* Connect / Disconnect button */}
				<div className="px-4 mb-4">
					{isLoading ? (
						// the background has not said how the proxy stands: neither
						// Connect nor Disconnect yet
						<div aria-busy="true" data-testid="connection-loading">
							<UrButton loading disabled variant="secondary" fullWidth>
								<UrText>{" "}</UrText>
							</UrButton>
						</div>
					) : showsDisconnect ? (
						<UrButton onClick={handleDisconnect} loading={false} disabled={false} variant="secondary" fullWidth>
							<UrText>{getMessage("disconnect")}</UrText>
						</UrButton>
					) : (
						<UrButton
							onClick={() => handleConnect(selectedLocation ?? undefined)}
							loading={isConnecting}
							disabled={isConnecting}
							fullWidth
						>
							<UrText>{getMessage("connect")}</UrText>
						</UrButton>
					)}

					{isWaiting && (
						<p
							className="mt-2 text-xs"
							data-testid="waiting-for-provider"
							style={{ color: "var(--ur-color-yellow-light)" }}
						>
							{getMessage("extension_waiting_for_provider_held")}
						</p>
					)}

					{/* what the wait is for can't be read without the token: the account
					    may be out of data, or the device limit reached */}
					{isWaiting && !tokenHeld && !askSignIn && (
						<SignInAgain text={getMessage("extension_waiting_sign_in")} disconnects={true} onSignIn={handleSignInAgain} />
					)}

					{/* the popup never leaves the chosen location by itself; another one
					    needs the token */}
					{isWaiting && selectedLocation && tokenHeld && (
						<p className="mt-1 text-xs opacity-70" data-testid="waiting-pick-location">
							{getMessage("extension_waiting_pick_location")}
						</p>
					)}

					{webRtcNotHeld && (
						<p className="mt-2 text-xs" data-testid="webrtc-not-held" style={{ color: "var(--ur-color-yellow-light)" }}>
							{getMessage(webRtcOtherExtension ? "extension_webrtc_other_extension" : "extension_webrtc_not_limited")}
						</p>
					)}

					{isBlocked && (
						<p className="mt-2 text-xs" style={{ color: "var(--ur-color-yellow-light)" }}>
							{getMessage(
								blocked?.control === "policy" ? "extension_proxy_policy" : "extension_proxy_other_extension",
							)}
						</p>
					)}

					{outOfBalance && (
						<OutOfDataNotice
							alert={outOfBalance}
							offer={outOfDataOffer}
							turnOnAlerts={turnOnAlertsButton}
							disconnect={handleDisconnect}
						/>
					)}

					{clientLimit && <ClientLimitNotice alert={clientLimit} />}

					{/* low data says nothing once the data is out: the alert above does */}
					{dataPlanAlerts.lowData && !outOfBalance && <LowDataBanner alert={dataPlanAlerts.lowData} />}

					{/* what needs doing now comes first: the notice waits for it */}
					{hostedProxies.graceEndTime !== null && !outOfBalance && !clientLimit && (
						<HostedProxiesGraceNotice
							endTime={hostedProxies.graceEndTime}
							onGetPro={openProStep}
							onClose={closeGrace}
						/>
					)}

					{dataPlanAlerts.proEnding && <ProEndingBanner alert={dataPlanAlerts.proEnding} />}

					{askSignIn && connectionError && (
						<SignInAgain text={connectionError} disconnects={isHeld} onSignIn={handleSignInAgain} />
					)}

					{keptProxyError && (
						<div className="mt-2 flex flex-col gap-1">
							{!signInRequired && (
								<span className="text-xs" style={{ color: "var(--ur-color-coral)" }}>
									{connectionError}
								</span>
							)}
							{keptLocationNote && (
								<span className="text-xs opacity-70">{getMessage("extension_location_unchanged")}</span>
							)}
						</div>
					)}

					{reachability.unreachable && !isWaiting && !isOutOfBalance && !isClientLimit && (
						<p className="mt-2 text-xs" style={{ color: "var(--ur-color-yellow-light)" }}>
							{getMessage("extension_proxy_active_network_unreachable")}
						</p>
					)}

					{connectFailed && (
						<div className="mt-2 flex items-center gap-2">
							<span className="text-xs flex-1" style={{ color: "var(--ur-color-coral)" }}>
								{connectionError}
							</span>
							<UrButton
								variant="secondary"
								onClick={() => {
									networkRetry.reset();
									void handleConnect(selectedLocation ?? undefined);
								}}
							>
								<UrText variant="small">{getMessage("retry")}</UrText>
							</UrButton>
						</div>
					)}
				</div>

				{/* Settings toggles. min-h-0 and its own scroll: when the notices
				    above take the room, the settings scroll rather than push the
				    status line out of the popup */}
				<div className="px-4 flex-1 min-h-0 overflow-y-auto flex flex-col gap-2">
					<div className="rounded-xl p-3 flex flex-col gap-3" style={{ background: "var(--color-surface-2)" }}>
						{/* No kill switch (owner, 2026-12-16): while connected the
						    browser's traffic waits for a provider whatever it would
						    say, and the extension cannot block a browser it does not
						    proxy, so it had no case left to decide. The toggle and
						    its setting were removed. */}
						{/* Location sync (geolocation override) */}
						<div className="flex flex-col gap-1">
							<label className="flex cursor-pointer items-center justify-between gap-2">
								<span className="text-xs font-medium flex-1 min-w-0">
									{getMessage("sync_device_location_with_provider")}
								</span>
								<ToggleSwitch
									enabled={geoSync.value}
									onToggle={handleGeoSyncToggle}
									saving={geoSync.saving}
									label={getMessage("sync_device_location_with_provider")}
								/>
							</label>
							{geoSync.failed && (
								<span className="text-[10px] leading-tight" role="alert" style={{ color: "var(--ur-color-coral)" }}>
									{getMessage("extension_setting_not_saved")}
								</span>
							)}
							<span className="text-[10px] opacity-60 leading-tight">{geoSyncNote}</span>
							{/* honest scope: a page-level shim, not a device or browser guarantee */}
							<span className="text-[10px] opacity-50 leading-tight">
								{getMessage("mock_location_disclosure_browser_only")}
							</span>
							{geoSync.value && (
								<span className="text-[10px] opacity-50 leading-tight">
									{getMessage("mock_location_disclosure_sites_can_detect")}
								</span>
							)}
						</div>

						{/* Data and plan alerts: whether low data and a Pro ending also
						    post a notification, where the browser allows one (never the
						    banners). Not where this browser cannot show the extension's
						    notifications at all */}
						{alertsPermission !== "unavailable" && (
							<div className="flex flex-col gap-1" data-testid="data-plan-alerts-row">
								<label className="flex cursor-pointer items-center justify-between gap-2">
									<span className="flex flex-col gap-0.5 flex-1 min-w-0">
										<span className="text-xs font-medium">{getMessage("settings_data_plan_alerts")}</span>
										<span className="text-[10px] opacity-50 leading-tight">
											{getMessage("settings_data_plan_alerts_description")}
										</span>
									</span>
									<ToggleSwitch
										enabled={dataPlanAlertsSetting.value}
										onToggle={handleDataPlanAlertsToggle}
										saving={dataPlanAlertsSetting.saving}
										label={getMessage("settings_data_plan_alerts")}
									/>
								</label>
								{dataPlanAlertsSetting.failed && (
									<span className="text-[10px] leading-tight" role="alert" style={{ color: "var(--ur-color-coral)" }}>
										{getMessage("extension_setting_not_saved")}
									</span>
								)}
							</div>
						)}

						{/* Turn on alerts, with what it is for; the out-of-data alert
						    carries it while that shows */}
						{turnOnAlertsButton && !outOfBalance && (
							<div className="flex flex-col items-start gap-0.5" data-testid="turn-on-alerts-row">
								{turnOnAlertsButton}
								<span className="text-[10px] opacity-50 leading-tight">
									{getMessage("extension_out_of_data_alerts_note")}
								</span>
							</div>
						)}
					</div>
				</div>

				{/* Connection status indicator at bottom */}
				<div className="px-4 py-3 mt-auto">
					<div className="flex items-center gap-2" aria-busy={isLoading ? true : undefined}>
						<span
							className="size-2 rounded-full shrink-0 transition-colors duration-300"
							style={{
								backgroundColor: isActive
									? "var(--ur-color-green, #22c55e)"
									: isConnecting || isWaiting || isOutOfBalance || isClientLimit
										? "var(--ur-color-yellow-light, #fbbf24)"
										: "var(--ur-color-gray, #6b7280)",
							}}
						/>
						<span className="text-[11px] opacity-60" data-testid="connection-status">
							{statusLabel}
						</span>
					</div>
					{/* While connected, the browser's traffic goes through a hosted
					    HTTPS proxy, whose end of the connection runs on our servers:
					    no sealed session, and the apps are the most private path, as
					    ur.io says of every hosted proxy (owner, 2026-12-14) */}
					{isActive && (
						<p className="mt-1 ps-4 text-[10px] opacity-50 leading-tight" data-testid="no-seal-note">
							{getMessage("extension_no_seal")}
						</p>
					)}
				</div>
			</div>

			{/* ── Right Panel: Location List ── */}
			<div className="flex-1 h-full flex flex-col" style={{ background: "var(--color-surface-0)" }}>
				{/* Search header */}
				<div className="px-4 pt-4 pb-3">
					<p className="text-center text-xs font-medium opacity-50 mb-2">{getMessage("search_providers_input_label")}</p>
					<div className="rounded-xl overflow-hidden" style={{ background: "var(--color-surface-2)" }}>
						<UrInput
							placeholder={getMessage("search_providers_input_placeholder")}
							value={query}
							onInput={(e) => setQuery(e.detail.value)}
						/>
					</div>
				</div>

				{/* Location list */}
				{locationsLoading ? (
					<div className="flex py-8 justify-center">
						<UrIconSpinner size={1.2} />
					</div>
				) : loadingLocationsError ? (
					<div className="flex flex-col items-center justify-center py-8 gap-3">
						<UrIconNetworkInstability className="size-8 opacity-60" />
						<UrText variant="small" className="opacity-60">
							{getMessage("something_went_wrong")}
						</UrText>
						<UrButton variant="secondary" onClick={retry}>
							<UrText>{getMessage("retry")}</UrText>
						</UrButton>
					</div>
				) : (
					<div className="flex-1 overflow-y-auto px-4 pb-4">
						{query.length === 0 && (
							<LocationsSection label={getMessage("promoted")}>
								<UrLocationListItem
									locationKey="best-available-provider"
									name={getMessage("best_available_provider")}
									onClick={selectBestAvailable}
									strongPrivacy={false}
									unstable={false}
								/>
							</LocationsSection>
						)}

						{filteredLocations.best_matches && filteredLocations.best_matches.length > 0 && (
							<LocationsSection label={getMessage("best_matches")}>
								{filteredLocations.best_matches.map((location) => (
									<UrLocationListItem
										key={listKey(location)}
										locationKey={locationKey(location)}
										name={locationDisplayName(location)}
										providerCount={location.provider_count}
										onClick={() => selectLocation(location)}
										strongPrivacy={location.strong_privacy}
										unstable={!location.stable}
									/>
								))}
							</LocationsSection>
						)}

						{filteredLocations.countries && filteredLocations.countries.length > 0 && (
							<LocationsSection label={getMessage("countries")}>
								{filteredLocations.countries.map((location) => (
									<UrLocationListItem
										key={listKey(location)}
										locationKey={locationKey(location)}
										name={locationDisplayName(location)}
										providerCount={location.provider_count}
										onClick={() => selectLocation(location)}
										strongPrivacy={location.strong_privacy}
										unstable={!location.stable}
									/>
								))}
							</LocationsSection>
						)}

						{/* Search mode: regions as headers with cities nested */}
						{filteredLocations.region_groups && filteredLocations.region_groups.length > 0 && (
							<RegionGroupedList
								groups={filteredLocations.region_groups}
								onSelectLocation={selectLocation}
							/>
						)}

						{/* Non-search mode: standalone cities and regions */}
						{!filteredLocations.region_groups && filteredLocations.cities && filteredLocations.cities.length > 0 && (
							<LocationsSection label={getMessage("cities")}>
								{filteredLocations.cities.map((location) => (
									<UrLocationListItem
										key={listKey(location)}
										locationKey={locationKey(location)}
										name={locationDisplayName(location)}
										providerCount={location.provider_count}
										onClick={() => selectLocation(location)}
										strongPrivacy={location.strong_privacy}
										unstable={!location.stable}
									/>
								))}
							</LocationsSection>
						)}

						{!filteredLocations.region_groups && filteredLocations.regions && filteredLocations.regions.length > 0 && (
							<LocationsSection label={getMessage("regions")}>
								{filteredLocations.regions.map((location) => (
									<UrLocationListItem
										key={listKey(location)}
										locationKey={locationKey(location)}
										name={locationDisplayName(location)}
										providerCount={location.provider_count}
										onClick={() => selectLocation(location)}
										strongPrivacy={location.strong_privacy}
										unstable={!location.stable}
									/>
								))}
							</LocationsSection>
						)}

						{filteredLocations.devices && filteredLocations.devices.length > 0 && (
							<LocationsSection label={getMessage("devices")}>
								{filteredLocations.devices.map((location) => (
									<UrLocationListItem
										key={listKey(location)}
										locationKey={locationKey(location)}
										name={locationDisplayName(location)}
										providerCount={location.provider_count}
										onClick={() => selectLocation(location)}
										strongPrivacy={location.strong_privacy}
										unstable={!location.stable}
									/>
								))}
							</LocationsSection>
						)}
					</div>
				)}
			</div>
		</Screen>
	);
};

// ── Sub-components ───────────────────────────────────────────────────────────

const LocationsSection: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
	<div className="mb-2">
		<div className="sticky top-0 z-10 py-2 px-1" style={{ background: "var(--color-surface-0)" }}>
			<span className="text-[11px] font-semibold uppercase tracking-wider opacity-40">{label}</span>
		</div>
		<div className="rounded-xl overflow-hidden" style={{ background: "var(--color-surface-1)" }}>
			{children}
		</div>
	</div>
);

const RegionGroupedList: React.FC<{
	groups: RegionGroup[];
	onSelectLocation: (location: ConnectLocation) => void;
}> = ({ groups, onSelectLocation }) => (
	<div className="mb-2">
		<div className="sticky top-0 z-10 py-2 px-1" style={{ background: "var(--color-surface-0)" }}>
			<span className="text-[11px] font-semibold uppercase tracking-wider opacity-40">{getMessage("regions")}</span>
		</div>
		{groups.map((group) => (
			<div key={group.region ? listKey(group.region) : "__other__"} className="mb-2">
				{/* Region header; the sdk's region-less group (cities whose region
				    is not in the result) is a label, not a location */}
				{group.region ? (
					<div className="rounded-xl overflow-hidden" style={{ background: "var(--color-surface-1)" }}>
						<UrLocationListItem
							locationKey={locationKey(group.region)}
							name={group.region.name}
							providerCount={group.region.provider_count}
							onClick={() => group.region && onSelectLocation(group.region)}
							strongPrivacy={group.region.strong_privacy}
							unstable={!group.region.stable}
						/>
					</div>
				) : (
					<div className="py-1 px-1" data-testid="region-group-other">
						<span className="text-[11px] font-semibold opacity-60">{getMessage("other")}</span>
					</div>
				)}
				{/* Nested cities */}
				{group.cities.length > 0 && (
					<div className="ml-4 mt-1 rounded-xl overflow-hidden" style={{ background: "var(--color-surface-1)" }}>
						{group.cities.map((city) => (
							<UrLocationListItem
								key={listKey(city)}
								locationKey={locationKey(city)}
								name={city.name}
								providerCount={city.provider_count}
								onClick={() => onSelectLocation(city)}
								strongPrivacy={city.strong_privacy}
								unstable={!city.stable}
							/>
						))}
					</div>
				)}
			</div>
		))}
	</div>
);

// A line that asks for a new sign-in, with its button. `disconnects`: the
// button takes the proxy off first, and the line says so.
const SignInAgain: React.FC<{ text: string; disconnects: boolean; onSignIn: () => void }> = ({
	text,
	disconnects,
	onSignIn,
}) => (
	<div className="mt-2 flex items-center gap-2" data-testid="sign-in-again">
		<div className="flex-1 flex flex-col gap-1">
			<span className="text-xs" style={{ color: "var(--ur-color-yellow-light)" }}>
				{text}
			</span>
			{disconnects && (
				<span className="text-xs opacity-70">{getMessage("out_of_data_buy_data_disconnect_note")}</span>
			)}
		</div>
		<UrButton variant="secondary" onClick={onSignIn}>
			<UrText variant="small">{getMessage("sign_in")}</UrText>
		</UrButton>
	</div>
);

// On or off, at once: the look every app's switch has (mmm/DESIGNSTYLE.md,
// "Controls"), in the pointer's size, 40 by 20. It stands at the end of a
// label, so a press anywhere on its row turns it. While its change is saved it
// keeps the focus and takes no other. `enabled` is null until the stored
// setting is read: the switch is then a dimmed track with no thumb, neither on
// nor off, and does nothing.
const ToggleSwitch: React.FC<{
	enabled: boolean | null;
	onToggle: () => void;
	saving?: boolean;
	label: string;
}> = ({ enabled, onToggle, saving, label }) => (
	<button
		type="button"
		role={enabled === null ? undefined : "switch"}
		aria-checked={enabled === null ? undefined : enabled}
		aria-busy={enabled === null || saving ? true : undefined}
		onClick={onToggle}
		disabled={enabled === null}
		aria-label={label}
		className={`inline-flex h-5 w-10 shrink-0 cursor-pointer rounded-full p-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ur-color-focus)] disabled:opacity-[0.38] disabled:cursor-default ${
			enabled ? "bg-control-on hover:bg-control-on-hover active:bg-control-on-pressed" : "bg-control-off"
		}`}
	>
		{enabled !== null && (
			<span
				className={`pointer-events-none h-3 w-3 rounded-full bg-switch-thumb transition-[margin] ${enabled ? "ms-5" : ""}`}
			/>
		)}
	</button>
);

export default ConnectScreen;
