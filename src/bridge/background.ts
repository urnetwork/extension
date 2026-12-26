// App content-channel bridge (background side), and the owner of the install's
// one hosted proxy client.
//
// The ur.io app talks to the extension through a content script (content.ts)
// that relays window.postMessage requests over a long-lived Port to this
// service. The extension owns both proxy-session credentials and the actual
// device-rpc websocket. This bridge exposes lifecycle/status verbs; opaque SDK
// rpc frames use the dedicated service in device-rpc.ts. Secrets never cross
// either bridge into the page.
//
// Verbs: PING, GET_STATUS, GET_USER, GET_SESSION, SETUP, RENEW_SESSION,
// REFRESH_JWT, CONNECT, DISCONNECT, GET_GEO_SYNC, SET_PROVIDER_LOCATIONS,
// SET_LOCATION, SET_PERFORMANCE_PROFILE. GET_KILL_SWITCH and SET_KILL_SWITCH
// are gone with the extension's kill switch (owner, 2026-12-16): an older page
// that sends them is answered "Unknown verb", and GET_STATUS no longer has a
// killSwitch, which such a page reads as unknown.
// Events (broadcast to every connected ur.io tab): SESSION_CHANGED,
// USER_CHANGED, GEO_SYNC_CHANGED, APPLY_LOCATION (a popup pick with the time
// it was made, see handleExtensionLocationChange). This control channel
// carries no device-state model; the dedicated device-rpc channel carries
// opaque bytes and the app subscribes to SDK listeners natively. Wire shapes
// live in protocol.ts.
//
// The extension's own sign-in (owner decision 2026-11-18, utils/own-sign-in.ts):
// the extension signs in with a session of its own, which the account's
// Sessions list shows apart and a sign-out on ur.io leaves signed in. PING
// answers what this version's bridge does (protocol.ts BRIDGE_CAPABILITIES:
// setupAuthCode, renewSession), and the page keys off it.
//   SETUP {authCode, networkId, networkName} — a one-use sign-in code the page
//     created with its own sign-in. The extension redeems it (one request id;
//     the same code and id sent once more only when the answer was lost) and
//     checks the sign-in (not a guest's, of networkId when given) before
//     anything changes; only then does the new one replace the old: another
//     account's is torn down, and the same account signing in again keeps its
//     hosted proxy and stays connected. A failure leaves the old identity as
//     it was and throws a code the page branches on: auth_code_refused,
//     session_limit_reached or wrong_network. An older page's SETUP {jwt}
//     still hands over the page's own token, which shares the page's session.
//   RENEW_SESSION — renews the extension's own token now and answers {status:
//     renewed | no_session | signed_out}. signed_out: the server rejected the
//     renewal (the sign-in was revoked in Sessions, or expired), and the
//     extension signed out locally, as its popup's sign-out does.
//   CONNECT and SET_LOCATION need the token for a new hosted proxy only.
//     Without one at hand they answer sign_in_required, and SETUP with a code
//     signs the extension in again.
//   REFRESH_JWT {byJwt} — an older page's push after a payment. The page's
//     token is never adopted: the extension renews its own instead and
//     answers refreshed (no_session and wrong_network as before), so the page
//     does not fall back to SETUP {jwt}.
// The token is held for the browser's session only, and who is signed in is
// stored (utils/network-credential.ts). After a restart the extension is
// signed in without a token: GET_STATUS and GET_USER answer the user, the
// hosted proxy goes on, connects and disconnects, and only what asks the
// server about the account needs a new sign-in.
//
// Pro bought on ur.io for the extension (utils/pro-step.ts; PING's proSignIn and
// proPurchase):
//   PRO_SIGN_IN {haveNetworkId?} — the page in the tab the Pro step opened asks
//     to be signed in to the extension's account. same_account when ur.io's
//     network is the extension's already; code {authCode, networkId,
//     networkName}, a one-use sign-in code, once for the tab; signed_out; and
//     unavailable for any other tab, a second question, or a code that could
//     not be made, for which the page uses ur.io's own sign-in.
//   PRO_PURCHASE {networkId, state} — what becomes of a purchase: confirming
//     (paid, not on the account yet), on (the network has Pro), ended (nothing
//     was paid). A hint that has the plan read again; answered ok at once.
// The extension renews its token itself on an alarm (OWN_SESSION_RENEW_ALARM)
// at networkTokenRenewalTime of the token, set whenever the token changes and at
// service worker start; a renewal that did not come back is tried again after
// renewRetryMs. An install from before, which holds ur.io's token, moves to a
// session of its own by itself (migrateToOwnSignIn), and leaves ur.io's alone;
// so does one that stored its own token, whose session is then signed out.
// Its popup's sign-out, and a setup that replaces its sign-in, sign its own
// session out on the server, bounded, so a signed-out extension does not stay
// listed as a live session; one that could not be signed out then waits for
// the network's next token (endEarlierSessions).
//
// The one hosted proxy client (owner, 2026-11-05: a single client per
// extension). The first connect provisions one hosted proxy client
// (POST /network/auth-client with a proxy config) and saves it (bridge/session.ts);
// every later connect, from the page or the popup, applies it again as the
// browser's one proxy (Chromium fixed_servers, Firefox proxy.onRequest) with
// no auth-client call, a disconnect only takes the proxy off, and nothing
// renews it: the server never expires a hosted proxy (its ProxyClient has no
// expiration). A connect at another location moves the hosted device when a
// ur.io tab can (handleExtensionLocationChange); otherwise it provisions a new
// client there, applies it, and removes the one it replaced before it answers,
// so at most two exist for a moment. When the network's proxy cap refuses that
// second one, the install gives its client back first and creates the new one
// in its slot (giveBackInstallClients). Setup and logout remove the client. The
// server can remove the client too (ur.io's Proxies page, a trim, the idle
// reap): once the health check finds it unreachable, the next connect asks the
// server whether it still has it and provisions anew if not
// (savedClientRemoved). Every
// client the extension stops using is released through utils/client-release.ts,
// which keeps a failed release for a later pass: a client that is not removed
// stays active on the server until its idle reap (about 30 days after its last
// use), counting against the network's cap of active proxies.
//
// Hosted proxies can be part of Pro (utils/hosted-proxies.ts has the states and
// why the proxy comes off). A network the server refuses one is not connected:
// connectInternal asks first when that was the server's last word, and
// provisionClient answers the refusal, decided on its reason. Neither gives the
// install's client back, removes it or replaces it, on any path: a later
// upgrade turns the same proxy back on, and until then nothing could be made in
// its place. A browser that is connected through a refused proxy is taken off
// it and told (endRefusedInternal), and connected again by itself once the
// server no longer refuses it (followHostedProxiesInternal), through the client
// it kept and with no new sign-in. A word that does not come refuses nothing.
//
// The one exception to "device state does not flow through the bridge" is
// SET_PROVIDER_LOCATIONS, and it is a data-source decision, not a sync
// channel: the geolocation override (content/geo-main.ts) needs the oldest
// connected provider's coordinates, and only the app holds a DeviceRemote —
// the extension owns transport but no Device implementation. The contract is:
//
//   1. on GEO_SYNC_CHANGED {enabled:true} (or a GET_GEO_SYNC answer saying
//      enabled), the app subscribes to
//      addConnectedProviderLocationChangeListener and pushes
//      SET_PROVIDER_LOCATIONS { locations: getConnectedProviderLocations() }
//      — the sdk's list, oldest connected first, pushed as-is;
//   2. it pushes again on every change, and stops on {enabled:false}.
//
// The extension picks the oldest entry that has coordinates and stores it (see
// utils/geo-sync.ts). Pushes are ignored while the toggle is off.
//
// The connect options are provisioning input, like CONNECT's location, not
// device state: the page applies a change to a live device itself, over the
// device-rpc. CONNECT may carry `performanceProfile` (the profile the page
// builds from its settings doc, in the shape its DeviceRemote takes), and
// SET_PERFORMANCE_PROFILE hands over a changed one without reconnecting. The
// extension keeps the last one per network and provisions every new client
// with it (see utils/performance-profile.ts).
import { proxyManager, type ProxyConfig } from "../utils/proxy-manager";
import { PROXY_CONTROL_REFUSALS, isControlRefusal, type ProxyView } from "../utils/proxy-control";
import { chromeStorageAdapter } from "../utils/storage-adapter";
import { BRIDGE_CAPABILITIES, BRIDGE_PORT_NAME, type PortRequestFrame } from "./protocol";
import {
	WELCOME_OFFER_REFUSED,
	activeProxyClientIds,
	authNetworkClient,
	issueWelcomeOffer,
	networkProxyList,
	proOffer,
	removeNetworkClient,
} from "./api";
import { buildAuthParams } from "../utils/auth-params";
import { parseJwtClaims } from "../utils/jwt-claims";
import { createSignInCode, networkTokenRenewalTime, renewNetworkToken } from "@urnetwork/sdk/client";
import { extensionApiClient } from "../utils/api-client";
import {
	OWN_SESSION_RENEW_ALARM,
	OWN_SIGN_IN_MIGRATION_ALARM,
	SIGN_IN_REQUIRED,
	STORAGE_KEY_OWN_SESSION_ID,
	STORAGE_KEY_OWN_SIGN_IN_MIGRATION,
	UNTAGGED_OWN_SESSION,
	defaultOwnSignInSettings,
	migrateOwnSignIn,
	migrationDue,
	migrationRetryDelayMs,
	ownSessionMark,
	redeemOwnSignIn,
	renewalDraw,
	revokeSession,
	sessionIdOf,
	type OwnSignInMigrationState,
} from "../utils/own-sign-in";
import type { CodeSignInAnswer } from "../utils/code-sign-in";
import {
	STORAGE_KEY_NETWORK_TOKEN,
	STORAGE_KEY_SIGNED_IN_NETWORK,
	addEarlierSession,
	earlierSessionIds,
	forgetSignIn,
	networkToken,
	removeEarlierSessions,
	signedInNetwork,
	storeSignIn,
} from "../utils/network-credential";
import {
	loadBridgeSession,
	saveBridgeSession,
	clearBridgeSession,
	type BridgeSessionRecord,
} from "./session";
import { isAllowedSender } from "../utils/origins";
import { DEV_BUILD } from "../utils/dev-build";
import {
	clearGeoSyncPosition,
	getGeoSyncEnabled,
	storeProviderLocations,
} from "../utils/geo-sync";
import { STORAGE_KEY_GEO_ENABLED } from "../content/geo-protocol";
import {
	loadPerformanceProfile,
	parsePerformanceProfile,
	storePerformanceProfile,
} from "../utils/performance-profile";
import type { ConnectLocation, PerformanceProfile } from "../utils/sdk-types";
import {
	addPendingReleaseClients,
	releaseClients,
	removePendingReleaseClients,
} from "../utils/client-release";
import {
	BEST_AVAILABLE_LOCATION_KEY,
	connectLocationKey,
	connectLocationPageId,
	handedLocation,
	locationIdKey,
} from "../utils/connect-location-key";
import { STORAGE_KEY_SELECTED_LOCATION, storedSelectedLocation } from "../utils/selected-location";
import {
	clearFailedClient,
	clearProxyHealth,
	failedClientId,
	questionClient,
	reportProxyUnreachable,
} from "../utils/proxy-health";
import {
	PRO_STEP_OFFER_SURFACE,
	asksForWelcomeOffer,
	forgetProPurchase,
	isProTabOf,
	keptProPurchase,
	noteWelcomeOfferAsked,
	openProTab,
	proTabClosed,
	reportProPurchase,
	takeProTabSignIn,
} from "../utils/pro-step";
import { closeAllDeviceRpcConnections } from "./device-rpc";
import { resetDataPlanAlerts } from "../utils/data-plan-alerts";
import {
	HOSTED_PROXIES_ALARM,
	HOSTED_PROXIES_REFUSAL,
	PROXY_RESUMED_MESSAGE,
	PRO_REQUIRED_READING,
	clearHostedProxiesEnded,
	forgetHostedProxies,
	hostedProxiesEnded,
	hostedProxiesInQuestion,
	isProRequired,
	isProRequiredRefusal,
	keepHostedProxies,
	keptHostedProxies,
	noteHostedProxies,
	scheduleHostedProxiesRead,
	startHostedProxiesEnded,
	tellHostedProxiesEnded,
	type HostedProxiesReading,
} from "../utils/hosted-proxies";

// An older version's session renewal alarm. Nothing renews now: an alarm left
// by one is cleared when it fires.
const RENEW_ALARM = "urn-bridge-session-renew";
const STORAGE_KEY_CLIENT_ID = "proxy_client_id";
// An older version's popup pool (several hosted proxies behind a PAC script or
// a Firefox listener), replaced by the one client and released
// (migrateLegacyMultiIp).
const STORAGE_KEY_MULTI_CLIENT_IDS = "multi_ip_client_ids";
const MULTI_IP_SLOTS_KEY = "multi_ip_slots";

const ownSignInSettings = defaultOwnSignInSettings();

// a connect that needs a token when none is at hand; an older ur.io page shows
// the sentence as it is
const SIGN_IN_AGAIN = {
	error: "Sign in to the extension again, then try once more.",
	code: SIGN_IN_REQUIRED,
} as const;

export type BridgeUser = {
	networkId: string | null;
	networkName: string | null;
	guestMode: boolean;
} | null;

export type BridgeSessionInfo = {
	connected: boolean;
	mode?: "standard" | "multi-ip";
	instanceId?: string | null;
	clientId?: string | null;
	expirationTime?: string;
	locationId?: string | null;
};

const ports = new Set<chrome.runtime.Port>();

// Serialize connect/disconnect/setup so overlapping requests (multiple tabs,
// the popup) cannot interleave provisioning and teardown.
let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
	const next = opChain.then(fn, fn);
	opChain = next.catch(() => {});
	return next;
}

function jwtNetworkId(jwt: string | null): string | null {
	const networkId = jwt ? parseJwtClaims(jwt)?.network_id : null;
	return typeof networkId === "string" && networkId !== "" ? networkId : null;
}

// the signed-in network, also without a token at hand
async function signedInNetworkId(): Promise<string | null> {
	return (await signedInNetwork())?.networkId ?? null;
}

// who is signed in, also without a token at hand
async function getUser(): Promise<BridgeUser> {
	const network = await signedInNetwork();
	return (
		network && {
			networkId: network.networkId,
			networkName: network.networkName,
			guestMode: network.guestMode,
		}
	);
}

// the proxy the browser is given for a saved client
function savedProxyConfig(record: BridgeSessionRecord): ProxyConfig {
	return {
		host: `${record.signedProxyId}.${record.proxyHost}`,
		port: record.httpsProxyPort,
		scheme: "https",
	};
}

function recordLocationKey(record: BridgeSessionRecord): string {
	return record.locationKey ?? locationIdKey(record.locationId);
}

async function getSessionInfo(): Promise<BridgeSessionInfo> {
	const state = await proxyManager.getActualProxyState();
	proxyManager.syncState(state);
	const record = await loadBridgeSession();

	if (state.enabled && state.mode === "fixed" && state.config) {
		// Chrome canonicalizes DNS hostnames to lowercase, while the server's
		// signed proxy id is uppercase base32. Hostname identity is case-insensitive.
		const configuredHost = state.config.host.toLowerCase();
		const recordedHost = record
			? `${record.signedProxyId}.${record.proxyHost}`.toLowerCase()
			: null;
		if (
			record &&
			configuredHost === recordedHost &&
			state.config.port === record.httpsProxyPort
		) {
			return {
				connected: true,
				mode: "standard",
				// An older record may predate apiBaseUrl. Keep the proxy connected but
				// do not advertise an attachable device until a complete session exists.
				instanceId: record.apiBaseUrl ? record.instanceId : null,
				clientId: record.clientId,
				expirationTime: record.expirationTime,
				locationId: record.locationId,
			};
		}

		// Active proxy without a matching record (e.g. session predating the
		// bridge): derive what we can from the proxy host. The first host label
		// is the signed proxy id by construction.
		const host = state.config.host;
		const dot = host.indexOf(".");
		if (0 < dot) {
			return {
				connected: true,
				mode: "standard",
				instanceId: null,
				clientId: await chromeStorageAdapter.getItem(STORAGE_KEY_CLIENT_ID),
			};
		}
		return { connected: true, mode: "standard", instanceId: null };
	}

	if (state.enabled && state.mode === "pac") {
		// an older version's pool, until migrateLegacyMultiIp replaces it
		return { connected: true, mode: "multi-ip" };
	}

	// the proxy is off; the install's client stays saved for the next connect
	return { connected: false };
}

async function storedMultiClientIds(): Promise<string[]> {
	const raw = await chromeStorageAdapter.getItem(STORAGE_KEY_MULTI_CLIENT_IDS);
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((id): id is string => typeof id === "string" && id !== "")
			: [];
	} catch {
		return [];
	}
}

// The clients the browser may be connected through right now: the saved
// client and an older version's pool. A failure pass never releases them.
async function liveClientIds(): Promise<string[]> {
	const clientIds = await storedMultiClientIds();
	const record = await loadBridgeSession();
	if (record?.clientId) clientIds.push(record.clientId);
	const storedClientId = await chromeStorageAdapter.getItem(STORAGE_KEY_CLIENT_ID);
	if (storedClientId) clientIds.push(storedClientId);
	return clientIds;
}

// The network the saved client belongs to: a record without one predates it and
// is the stored identity's.
async function savedClientNetworkId(): Promise<string | null> {
	return (await loadBridgeSession())?.networkId ?? (await signedInNetworkId());
}

// Releases `clientIds` and every pending client except `liveClientIdList`
// (utils/client-release.ts). With no jwt nothing can be released, so the
// clients are only written down for a later pass.
async function releaseBridgeClients(
	clientIds: string[],
	liveClientIdList: string[],
	jwt: string | null,
): Promise<void> {
	if (!jwt) {
		await addPendingReleaseClients(
			clientIds.filter((id) => !liveClientIdList.includes(id)),
			await signedInNetworkId(),
		);
		return;
	}
	await releaseClients(
		clientIds,
		liveClientIdList,
		jwtNetworkId(jwt),
		async (clientId) => (await removeNetworkClient(clientId, jwt)) !== false,
	);
}

// An older version's pool is over once the one client is applied, or the
// proxy is off: its clients are released and its keys removed.
async function releaseLegacyPool(jwt: string | null, savedClientId: string | null): Promise<void> {
	const legacyClientIds = await storedMultiClientIds();
	await chrome.storage.local.remove(MULTI_IP_SLOTS_KEY);
	if (legacyClientIds.length === 0) return;
	await addPendingReleaseClients(legacyClientIds, await signedInNetworkId());
	await chromeStorageAdapter.removeItem(STORAGE_KEY_MULTI_CLIENT_IDS);
	await releaseBridgeClients([], savedClientId ? [savedClientId] : [], jwt);
}

type ConnectOutcome =
	| { ok: true; session: BridgeSessionInfo }
	| { ok: false; error: string; code?: string };

// Connects the browser through the install's one client: the saved client when
// it is this network's and runs at `location`, else a new client at `location`
// that replaces it.
//
// Without a token at hand (utils/network-credential.ts) the saved client is
// applied also when a token would ask the server about it, or replace it: it
// may carry the browser still. Not a client saved for a device it was made
// without (bridge/session.ts deviceSent): it carries nothing. Any other
// connect is then refused with SIGN_IN_REQUIRED and leaves the browser as it
// was.
//
// The saved client is applied at once. Any other connect asks the operator's
// api first: whether the server still has a saved client the health check
// found unreachable (savedClientRemoved), and for a new client
// (provisionClient: a location picked while disconnected, a saved client to
// replace, the first connect), one to three calls, about 0.2 to 2 s, before
// there is a proxy of its own to set. Meanwhile a browser that is not
// connected goes through the saved client's proxy (owner 2026-12-18: "just
// keep using the old proxy url until a new one is created. the old one will
// just fail"): it is set before the first call (standInSavedClient), and the
// connect's proxy replaces it. Requests through it go out while that client
// lives, and fail once the server has removed it. It is no connection: no
// SESSION_CHANGED, no health count, no failed mark, no device-rpc, and the
// popup shows none (utils/proxy-manager.ts standIn). A connect that fails, or
// throws, takes it off, so the browser goes back to its own settings, as after
// a Disconnect (the extension has no kill switch). With no saved client of
// this network (the first connect after install, or another network's), the
// browser keeps its own settings until the new client's proxy is set. A
// browser that is connected already keeps its proxy until the new one replaces
// it, and a failed connect leaves it, as before. Earlier on 2026-12-18 a
// placeholder proxy (127.0.0.1:2) held the requests instead; the owner chose
// the saved client's proxy over it the same day.
async function connectInternal(location: ConnectLocation | undefined): Promise<ConnectOutcome> {
	const network = await signedInNetwork();
	const jwt = await networkToken();
	if (!network) {
		return {
			ok: false,
			error: "The extension is not set up with a network.",
			code: "not_setup",
		};
	}
	// Another extension that holds the browser's proxy setting with priority, or
	// policy, keeps this one from setting it: refused before anything is
	// provisioned, and never applied under it (utils/proxy-manager.ts).
	const { control } = await proxyManager.readControl();
	if (isControlRefusal(control)) {
		const refusal = PROXY_CONTROL_REFUSALS[control];
		return { ok: false, error: refusal.message, code: refusal.code };
	}
	const networkId = network.networkId;
	// refused before a proxy is set, the saved client's or one that stands in:
	// it would carry nothing. Without a token the server can't be asked again,
	// so its last word stands until the person signs in
	if (jwt && (await connectNeedsPro(jwt, networkId))) {
		return refuseForPro(networkId, HOSTED_PROXIES_REFUSAL.message);
	}
	if (!jwt && isProRequired(await keptHostedProxies(networkId))) {
		return { ok: false, ...SIGN_IN_AGAIN };
	}

	const record = await loadBridgeSession();
	const saved =
		record &&
		!(record.replaceOnConnect && jwt) &&
		(record.deviceSent || !recordLocation(record)?.connect_location_id?.client_id) &&
		(!record.networkId || record.networkId === networkId) &&
		recordLocationKey(record) === connectLocationKey(location)
			? record
			: null;
	// the saved client, with no question for the server, or none to ask it
	// with: applied at once
	if (saved && (!jwt || !(await savedClientInQuestion(saved)))) {
		return applySavedClient(saved, jwt, networkId);
	}
	if (!jwt) {
		return { ok: false, ...SIGN_IN_AGAIN };
	}

	// the api is asked before there is a proxy of the connect's own: the saved
	// client's stands in meanwhile
	const standingIn = await standInSavedClient(record, networkId);
	try {
		const outcome =
			saved && !(await savedClientRemoved(saved, jwt))
				? await applySavedClient(saved, jwt, networkId)
				: await provisionClient(location, jwt, networkId);
		if (!outcome.ok && standingIn) {
			await proxyManager.endStandIn();
		}
		return outcome;
	} catch (err) {
		if (standingIn) {
			await proxyManager.endStandIn();
		}
		throw err;
	}
}

// Sets the saved client's proxy while a connect asks the api for its own, when
// the browser is not connected (utils/proxy-manager.ts standIn). Not another
// network's client: it would carry this network's requests on another
// account's client. A record without a network predates it and is the stored
// identity's (setup and sign-out remove the record). Returns whether it set
// it.
async function standInSavedClient(record: BridgeSessionRecord | null, networkId: string | null): Promise<boolean> {
	if (!record || (record.networkId && record.networkId !== networkId)) {
		return false;
	}
	// connected: its proxy stays until the new one replaces it
	if ((await proxyManager.getActualProxyState()).enabled) {
		return false;
	}
	await proxyManager.standIn(savedProxyConfig(record));
	return true;
}

// Whether the saved client's fate is a question for the server: the health
// check found it unreachable (savedClientRemoved).
async function savedClientInQuestion(record: BridgeSessionRecord): Promise<boolean> {
	return Boolean(record.clientId) && (await failedClientId()) === record.clientId;
}

// Whether the server removed the saved client. The server can remove a client
// the install still holds (ur.io's Proxies page, a trim, the idle reap after 30
// days), and the proxy then refuses every request through it, so applying it
// again only fails the health check again. It is asked only once the health
// check found the client unreachable (utils/proxy-health.ts), since the answer
// walks the network's active clients. A list that does not come back keeps the client
// and asks again on the next connect; a list that has it ends the question.
async function savedClientRemoved(record: BridgeSessionRecord, jwt: string): Promise<boolean> {
	if (!record.clientId || !(await savedClientInQuestion(record))) return false;
	const activeClientIds = await activeProxyClientIds(jwt);
	if (activeClientIds === null) return false;
	if (activeClientIds.has(record.clientId)) {
		await clearFailedClient();
		return false;
	}
	return true;
}

// The saved client, applied again: nothing is provisioned.
async function applySavedClient(
	record: BridgeSessionRecord,
	jwt: string | null,
	networkId: string | null,
): Promise<ConnectOutcome> {
	await proxyManager.enable(savedProxyConfig(record));
	if (record.networkId !== networkId || record.locationKey === undefined) {
		await saveBridgeSession({ ...record, networkId, locationKey: recordLocationKey(record) });
	}
	if (record.clientId) {
		await chromeStorageAdapter.setItem(STORAGE_KEY_CLIENT_ID, record.clientId);
	}
	// a connect starts the health count afresh and ends a report of a wait
	await clearProxyHealth();
	await clearHostedProxiesEnded();
	await releaseLegacyPool(jwt, record.clientId);

	const session = await getSessionInfo();
	broadcast("SESSION_CHANGED", { session, reason: "connect" });
	return { ok: true, session };
}

// A new client at `location`, applied, and then the client it replaces
// removed: the first connect, another network's saved client, a saved client
// the server removed, or a location no ur.io tab could move the hosted device
// to. At the plan's proxy cap the new client is refused while the network
// still holds the one it replaces; the install then gives its client back and
// creates the new one in that slot (giveBackInstallClients), since it keeps one.
// `giveBack: false` keeps the refusal instead, and the browser on the client
// it has (a replacement nobody asked for: migrateToOwnSignIn).
// A refusal because hosted proxies are part of Pro is not the cap's, whatever
// flags it carries: nothing is given back for it and no second create is tried
// (refuseForPro).
async function provisionClient(
	location: ConnectLocation | undefined,
	jwt: string,
	networkId: string | null,
	options: { giveBack?: boolean } = {},
): Promise<ConnectOutcome> {
	const authParams = buildAuthParams(location, await loadPerformanceProfile());
	let result = await authNetworkClient(authParams, jwt);
	const gaveBack =
		options.giveBack !== false &&
		!isProRequiredRefusal(result.error) &&
		Boolean(result.error?.client_limit_exceeded) &&
		(await giveBackInstallClients(jwt, networkId));
	if (gaveBack) {
		result = await authNetworkClient(authParams, jwt);
	}
	// the replacement did not happen after the install gave its clients back
	const replacementFailed = async () => {
		if (gaveBack) {
			await leaveGivenBackProxy();
		}
	};

	const claims = result.by_client_jwt ? parseJwtClaims(result.by_client_jwt) : null;
	const newClientId = typeof claims?.client_id === "string" ? claims.client_id : null;
	if (newClientId) {
		// written down before anything here can fail, and taken off once it is
		// the saved client; a client that does not become it is released, never
		// left active on the server
		await addPendingReleaseClients([newClientId], networkId);
	}
	// what the browser is connected through until the new client replaces it
	const replacedClientIds = (await liveClientIds()).filter((id) => id !== newClientId);
	const replacedNetworkId = await savedClientNetworkId();
	const releaseNewClient = async () => {
		if (newClientId) {
			await releaseBridgeClients([newClientId], replacedClientIds, jwt);
		}
	};

	if (result.error && isProRequiredRefusal(result.error)) {
		await releaseNewClient();
		return refuseForPro(networkId, result.error.message);
	}

	if (result.error) {
		const code = result.error.upgrade_required
			? "upgrade_required"
			: result.error.client_limit_exceeded
				? "client_limit"
				: undefined;
		await releaseNewClient();
		await replacementFailed();
		return { ok: false, error: result.error.message, code };
	}

	const pr = result.proxy_config_result;
	if (
		!result.by_client_jwt ||
		!pr?.auth_token ||
		!pr.instance_id ||
		!pr.proxy_host ||
		!pr.https_proxy_port ||
		(!pr.api_base_url && !pr.api_port)
	) {
		await releaseNewClient();
		await replacementFailed();
		return {
			ok: false,
			error: "Incomplete proxy configuration received",
			code: "incomplete_config",
		};
	}

	try {
		await proxyManager.enable({
			host: `${pr.auth_token}.${pr.proxy_host}`,
			port: pr.https_proxy_port,
			scheme: "https",
		});
	} catch (err) {
		await releaseNewClient();
		await replacementFailed();
		throw err;
	}

	const apiBaseUrl =
		pr.api_base_url ??
		(pr.api_port ? `https://api.${pr.proxy_host}:${pr.api_port}` : null);

	const record: BridgeSessionRecord = {
		clientId: newClientId,
		instanceId: pr.instance_id,
		signedProxyId: pr.auth_token,
		proxyHost: pr.proxy_host,
		httpsProxyPort: pr.https_proxy_port,
		apiBaseUrl,
		expirationTime: pr.expiration_time,
		locationId: connectLocationPageId(location),
		locationKey: connectLocationKey(location),
		deviceSent: Boolean(location?.connect_location_id?.client_id),
		networkId,
	};
	await saveBridgeSession(record);
	// Close the prior authenticated socket only after its replacement session is
	// durable, so DeviceRemote reconnects against the new extension-owned data.
	closeAllDeviceRpcConnections("device session changed");
	if (newClientId) {
		await chromeStorageAdapter.setItem(STORAGE_KEY_CLIENT_ID, newClientId);
		await removePendingReleaseClients([newClientId]);
	}
	await clearProxyHealth();
	await clearFailedClient();
	await clearHostedProxiesEnded();
	// The client this one replaced, and an older version's pool, are over:
	// removed before this answers, so the network holds two clients only for
	// this moment. A failed release stays pending for a later pass.
	if (0 < replacedClientIds.length) {
		await addPendingReleaseClients(replacedClientIds, replacedNetworkId);
		await chromeStorageAdapter.removeItem(STORAGE_KEY_MULTI_CLIENT_IDS);
		await chrome.storage.local.remove(MULTI_IP_SLOTS_KEY);
	}
	await releaseBridgeClients([], newClientId ? [newClientId] : [], jwt);

	const session = await getSessionInfo();
	broadcast("SESSION_CHANGED", { session, reason: "connect" });
	return { ok: true, session };
}

// Gives back the install's own clients, the saved client and an older
// version's pool, so that a replacement the plan's proxy cap refused can take
// their slot: the clients are released, staying pending if a release fails,
// and the saved record goes. The browser's proxy setting is left as it is, so
// a connected browser never goes direct here: its requests fail until the
// replacement is applied over it. An older version's pool of 5 fills the free
// plan's cap by itself, so without this its upgrade could never connect. A
// first connect at the cap, or a saved client of another network, gives
// nothing back and keeps the refusal. Returns whether any client was given
// back.
//
// The cap and the create rate refuse alike (client_limit_exceeded), so a
// replacement the rate refused gives the client back too, and its retry is
// refused again: a connected browser stays on the proxy of the client it gave
// back, waiting, with the server's "try again in a minute"
// (leaveGivenBackProxy).
async function giveBackInstallClients(jwt: string, networkId: string | null): Promise<boolean> {
	const record = await loadBridgeSession();
	if (record?.networkId && record.networkId !== networkId) {
		return false;
	}
	const clientIds = await liveClientIds();
	if (clientIds.length === 0) {
		return false;
	}
	await addPendingReleaseClients(clientIds, networkId);
	closeAllDeviceRpcConnections("device session replaced");
	await clearBridgeSession();
	await chromeStorageAdapter.removeItem(STORAGE_KEY_CLIENT_ID);
	await chromeStorageAdapter.removeItem(STORAGE_KEY_MULTI_CLIENT_IDS);
	await chrome.storage.local.remove(MULTI_IP_SLOTS_KEY);
	await releaseBridgeClients([], [], jwt);
	return true;
}

// The replacement failed after the install gave its clients back, so a
// connected browser still points at a client that is gone. Its proxy stays
// set: the user connected, and only their Disconnect
// takes the proxy off (connect/CODESTYLE.md, "Connected apps hold traffic
// until a provider is available", owner 2026-12-16). Its traffic waits there
// until a connect succeeds or the user disconnects, and the popup shows the
// wait for a provider at once rather than after three failed checks. Until
// 2026-12-16 a kill switch that was off took the proxy off here. A browser
// that was not connected has no proxy of the extension's set, or the saved
// client's standing in, which is no connection (getActualProxyState reports
// none): nothing is reported, and the connect takes it off (connectInternal).
async function leaveGivenBackProxy(): Promise<void> {
	await clearProxyHealth();
	const state = await proxyManager.getActualProxyState();
	if (state.enabled) {
		await reportProxyUnreachable();
	}
	const session = await getSessionInfo();
	broadcast("SESSION_CHANGED", { session, reason: session.connected ? "changed" : "disconnect" });
}

// ---- hosted proxies as a part of Pro (utils/hosted-proxies.ts) --------------

// What the server says now about the network's hosted proxies, kept; null when
// its list did not come back.
async function readHostedProxies(jwt: string): Promise<HostedProxiesReading | null> {
	const list = await networkProxyList(jwt).catch(() => null);
	return list ? noteHostedProxies(jwt, list) : null;
}

// Whether the server refuses the network a hosted proxy, so that a connect is
// not started. It is asked only when that was its last word, or its end time
// has passed (hostedProxiesInQuestion): no other connect waits on a read. A
// list that does not come back refuses nothing: the network may have Pro by
// now, so the connect goes on as any other, and the server still has the last
// word on it (a refused create, or the first check of the proxy).
async function connectNeedsPro(jwt: string, networkId: string | null): Promise<boolean> {
	if (!hostedProxiesInQuestion(await keptHostedProxies(networkId), Date.now())) {
		return false;
	}
	return isProRequired(await readHostedProxies(jwt));
}

// A connect the server refuses because the network needs Pro: kept, so the
// popup shows it, and a browser that is connected through a proxy is taken off
// it, since the server refuses that one too. The install's client and its
// saved record stay as they are.
async function refuseForPro(networkId: string | null, message: string): Promise<ConnectOutcome> {
	await keepHostedProxies(networkId, PRO_REQUIRED_READING);
	if ((await proxyManager.getActualProxyState()).enabled) {
		await endRefusedInternal(networkId);
	}
	return { ok: false, error: message, code: HOSTED_PROXIES_REFUSAL.code };
}

// Takes off the proxy the server refuses, and says so: the toolbar badge, the
// extension's page, and an open popup. Unlike a Disconnect it is written down
// (startHostedProxiesEnded), so the extension connects again once the server no
// longer refuses. The install's client, its record and an older version's pool
// stay: nothing is released.
async function endRefusedInternal(networkId: string | null): Promise<void> {
	await startHostedProxiesEnded(networkId, Date.now());
	closeAllDeviceRpcConnections("device session disconnected");
	try {
		await proxyManager.disable();
	} catch (err) {
		console.error("Failed to take off a proxy the server refuses:", err);
	}
	if ((await proxyManager.getActualProxyState()).enabled) {
		// still set, so nothing went out directly: the next check tries again
		await clearHostedProxiesEnded();
		return;
	}
	await clearProxyHealth();
	await clearGeoSyncPosition();
	broadcast("SESSION_CHANGED", { session: await getSessionInfo(), reason: "pro_required" });
	chrome.runtime.sendMessage({ type: "PROXY_HEALTH", outcome: "pro_required" }).catch(() => {});
	await tellHostedProxiesEnded();
}

// Brings the browser in line with what the server last said, right after it
// said it. Refused: a proxy that is still set comes off. Not refused: a browser
// that was taken off a refused proxy is connected again where it was. A browser
// the user left disconnected is left so. Run serialized.
async function followHostedProxiesInternal(): Promise<void> {
	const networkId = await signedInNetworkId();
	if (isProRequired(await keptHostedProxies(networkId))) {
		if ((await proxyManager.getActualProxyState()).enabled) {
			await endRefusedInternal(networkId);
		}
		return;
	}
	const ended = await hostedProxiesEnded();
	if (!ended || ended.networkId !== networkId) {
		return;
	}
	const record = await loadBridgeSession();
	if (record?.clientId) {
		// unused since the proxy came off, so the server's idle reap can have
		// removed it by now: the connect asks, and makes a new one if it did,
		// rather than leave the browser waiting at a proxy that is gone
		await questionClient(record.clientId);
	}
	const outcome = await connectInternal(record ? recordLocation(record) : await storedSelectedLocation());
	if (outcome.ok) {
		// an open popup shows the connection
		chrome.runtime
			.sendMessage({ type: PROXY_RESUMED_MESSAGE, view: await proxyViewForPopup().catch(() => undefined) })
			.catch(() => {});
	}
}

// Reads the server's word and follows it. The read is outside the serialized
// operations, so a slow one holds up no connect. While the proxy is off for a
// refusal, or a purchase is waited for, the next read is set whatever came of
// this one. `onRead` hears whether the word came back, before it is followed.
async function refreshHostedProxies(onRead?: (read: boolean) => void): Promise<void> {
	try {
		const jwt = await networkToken();
		const read = jwt ? (await readHostedProxies(jwt)) !== null : false;
		onRead?.(read);
		if (read) {
			await serialize(() => followHostedProxiesInternal());
		}
	} finally {
		await scheduleHostedProxiesRead();
	}
}

// The network's token was renewed, which is how ur.io says that a payment went
// through (RENEW_SESSION, REFRESH_JWT): a network that was told something about
// its hosted proxies is asked about again. No read for any other.
async function hostedProxiesAfterRenewal(): Promise<void> {
	const networkId = await signedInNetworkId();
	if ((await keptHostedProxies(networkId)) || (await hostedProxiesEnded())) {
		await refreshHostedProxies();
	}
}

function followRenewal(): void {
	hostedProxiesAfterRenewal().catch((err) => {
		console.error("Failed to read the hosted proxies after a renewal:", err);
	});
}

// At service worker start: an alarm the browser dropped as it restarted, while
// the proxy is off for a refusal or a purchase is waited for, and the badge.
async function ensureHostedProxiesRead(): Promise<void> {
	if (!(await chrome.alarms.get(HOSTED_PROXIES_ALARM))) {
		await scheduleHostedProxiesRead();
	}
	await tellHostedProxiesEnded();
}

// ---- the Pro step's purchase (utils/pro-step.ts) -----------------------------

// The reads of the price that were started. Only the newest one is kept: an
// older one can end after it, and know nothing of an offer issued meanwhile.
let priceReads = 0;

// What a year of Pro costs the network now, kept for the popup to show.
async function readProPrice(jwt: string, networkId: string | null): Promise<void> {
	const turn = ++priceReads;
	// a price that does not come back is not said: an older one can be wrong
	const offer = await proOffer(jwt, Date.now()).catch(() => null);
	if (turn !== priceReads) return;
	// read again: an answer that came meanwhile stands
	const kept = await keptHostedProxies(networkId);
	if (kept) {
		await keepHostedProxies(networkId, { prompt: kept.prompt, endTime: kept.endTime }, offer);
	}
}

// the welcome offer that is being asked for: a second popup shares it
let offering: Promise<void> | null = null;

/**
 * The Pro step is in the user's view with something to sell: the network is
 * issued its welcome offer (utils/pro-step.ts), if it never had one, and the
 * price is read again. Once for each network, and nothing while a purchase is
 * waited for. An offer that is refused, or an answer that does not come, is the
 * regular price, and never in the way of the step. Never rejects.
 */
export function proStepShownForPopup(): Promise<void> {
	if (!offering) {
		offering = offerWelcome()
			.catch((err) => {
				console.error("Failed to ask for the welcome offer:", err);
			})
			.finally(() => {
				offering = null;
			});
	}
	return offering;
}

async function offerWelcome(): Promise<void> {
	const jwt = await networkToken();
	const networkId = await signedInNetworkId();
	const now = Date.now();
	if (!jwt || !networkId || !(await keptHostedProxies(networkId))) return;
	if ((await keptProPurchase(networkId, now)) || !(await asksForWelcomeOffer(networkId, now))) return;
	// a price that is being read is from before the offer
	priceReads++;
	const answer = await issueWelcomeOffer(jwt, PRO_STEP_OFFER_SURFACE).catch(() => null);
	// not for a network the extension has left meanwhile
	if (answer && await signedInNetworkId() === networkId) {
		await noteWelcomeOfferAsked(networkId, answer.state === WELCOME_OFFER_REFUSED, now);
	}
	await readProPrice(jwt, networkId);
}

// how long a click on the step's button waits for the offer that is being
// issued: ur.io reads the price once as it loads, and then shows the one the
// step was about to show
const OFFER_BEFORE_TAB_MS = 2_000;

/** The Pro step's button: opens ur.io to pay, or brings back its tab. False when no tab shows it. */
export async function openProForPopup(resume: boolean): Promise<boolean> {
	if (offering) {
		await Promise.race([offering, new Promise((resolve) => setTimeout(resolve, OFFER_BEFORE_TAB_MS))]);
	}
	const networkId = await signedInNetworkId();
	if (!networkId || !(await openProTab(networkId, resume, Date.now()))) {
		return false;
	}
	await scheduleHostedProxiesRead();
	return true;
}

type ProSignInAnswer =
	// ur.io is signed in to the extension's network already: no code is made
	| { status: "same_account"; networkId: string; networkName: string }
	// a one-use sign-in code for the extension's network
	| { status: "code"; authCode: string; networkId: string; networkName: string }
	| { status: "signed_out" }
	// no code for this page: it uses ur.io's own sign-in
	| { status: "unavailable" };

// The page in the tab the Pro step opened asks to be signed in to the
// extension's account. Only that tab is told anything, and it gets one code: a
// page the user opened, or that a link opened, is no reason to hand out a
// sign-in. A code that could not be made costs the user a sign-in on ur.io,
// never the purchase.
async function proSignIn(haveNetworkId: unknown, tabId: number | undefined): Promise<ProSignInAnswer> {
	const jwt = await networkToken();
	const user = await getUser();
	if (!jwt || !user?.networkId) {
		return { status: "signed_out" };
	}
	const { networkId } = user;
	const networkName = user.networkName ?? "";
	const now = Date.now();
	if (!(await isProTabOf(tabId, networkId, now))) {
		return { status: "unavailable" };
	}
	if (haveNetworkId === networkId) {
		return { status: "same_account", networkId, networkName };
	}
	if (!(await takeProTabSignIn(tabId, networkId, now))) {
		return { status: "unavailable" };
	}
	const creation = await createSignInCode(extensionApiClient(), { token: jwt }).catch(() => null);
	// the extension signed out, or in to another account, while it was made
	if (creation?.kind !== "created" || await signedInNetworkId() !== networkId) {
		return { status: "unavailable" };
	}
	return { status: "code", authCode: creation.authCode, networkId, networkName };
}

// ur.io says what becomes of a purchase of Pro. A hint, from any ur.io page:
// "confirming" and "ended" change what the popup says while the plan is unread,
// and every word has the plan read. Another network's purchase is not this
// extension's.
async function followProPurchase(paidNetworkId: unknown, state: unknown): Promise<void> {
	const networkId = await signedInNetworkId();
	if (!networkId || paidNetworkId !== networkId) return;
	// a network that was told nothing waits for nothing
	if (!(await keptHostedProxies(networkId)) && !(await hostedProxiesEnded())) return;
	if (state === "confirming") {
		await reportProPurchase(networkId, networkId, Date.now());
	} else if (state === "ended") {
		await forgetProPurchase();
	} else if (state !== "on") {
		return;
	}
	await refreshHostedProxies();
}

/**
 * The health check found that the server refuses the install's proxy
 * (utils/proxy-health.ts "pro_required"): it comes off, and the user is told.
 * Nothing when a connect, a disconnect or a new answer came meanwhile.
 */
export function endRefusedProxy(): Promise<void> {
	return serialize(() => followHostedProxiesInternal());
}

/**
 * The browser started (chrome.runtime.onStartup) with a saved connection: when
 * the server's last word, or its end time, puts the proxy in question, it is
 * asked now rather than after the first failed check.
 */
export async function hostedProxiesAtBrowserStart(): Promise<void> {
	const kept = await keptHostedProxies(await signedInNetworkId());
	if (hostedProxiesInQuestion(kept, Date.now()) && (await proxyManager.getActualProxyState()).enabled) {
		await refreshHostedProxies();
	}
}

/**
 * The popup opened, or came back into view: reads the server's word, which the
 * popup shows from storage (utils/use-hosted-proxies.ts), and what a year of Pro
 * costs while there is a Pro step to say it in. `onRead` hears as soon as it is
 * known whether the word came back; the rest goes on. A network whose own token
 * says Pro, and that was never told anything, is not asked about.
 */
export async function hostedProxiesForPopup(onRead: (read: boolean) => void = () => {}): Promise<void> {
	const jwt = await networkToken();
	const networkId = await signedInNetworkId();
	if (!jwt) {
		// signed in with no token at hand: not read
		onRead(networkId === null);
		return;
	}
	if (
		parseJwtClaims(jwt)?.pro === true &&
		!(await keptHostedProxies(networkId)) &&
		!(await hostedProxiesEnded())
	) {
		onRead(true);
		return;
	}
	await refreshHostedProxies(onRead);
	if (await keptHostedProxies(networkId)) {
		await readProPrice(jwt, networkId);
	}
}

// Takes the proxy off. The install's client stays saved for the next connect.
async function disconnectInternal(
	reason: string = "disconnect",
	jwtOverride?: string | null,
): Promise<BridgeSessionInfo> {
	closeAllDeviceRpcConnections("device session disconnected");
	await chrome.alarms.clear(RENEW_ALARM);
	const jwt = jwtOverride !== undefined ? jwtOverride : await networkToken();

	try {
		await proxyManager.disable();
	} catch {
		// keep tearing down
	}
	await clearProxyHealth();
	// the user's Disconnect ends a proxy that was to come back by itself
	await clearHostedProxiesEnded();
	await releaseLegacyPool(jwt, (await loadBridgeSession())?.clientId ?? null);
	// no connection, no provider: the geolocation override stops reporting a
	// location that nothing is exiting through any more (the toggle itself is
	// left as the user set it)
	await clearGeoSyncPosition();

	const session = await getSessionInfo();
	broadcast("SESSION_CHANGED", { session, reason });
	return session;
}

// Takes the proxy off and removes the install's client: the extension's
// identity is changing (setup) or ending (logout), and the client belongs to
// the network it leaves.
async function endInternal(reason: string, jwtOverride?: string | null): Promise<BridgeSessionInfo> {
	const jwt = jwtOverride !== undefined ? jwtOverride : await networkToken();
	const record = await loadBridgeSession();
	const storedClientId = await chromeStorageAdapter.getItem(STORAGE_KEY_CLIENT_ID);
	// written down before the record goes, so a release that fails, or a worker
	// that stops midway, leaves the client to a later pass
	await addPendingReleaseClients(
		[record?.clientId, storedClientId].filter((id): id is string => Boolean(id)),
		await savedClientNetworkId(),
	);
	await clearBridgeSession();
	await chromeStorageAdapter.removeItem(STORAGE_KEY_CLIENT_ID);
	await clearFailedClient();
	await forgetHostedProxies();

	const session = await disconnectInternal(reason, jwt);
	await releaseBridgeClients([], [], jwt);
	return session;
}

// Replaces the extension's sign-in with `jwt`: `own` for a sign-in the
// extension redeemed itself (its session is marked, STORAGE_KEY_OWN_SESSION_ID),
// else a token a page handed over, whose session is the page's. Another
// account's sign-in is torn down first, with its token. The same account
// signing in again keeps the hosted proxy, and the browser stays connected.
async function setupInternal(
	jwt: string,
	networkName: string | undefined,
	own: boolean,
): Promise<{ user: BridgeUser }> {
	const claims = parseJwtClaims(jwt);
	if (!claims) {
		throw new Error("Invalid token");
	}
	if (claims.guest_mode) {
		// the web app has no guest entry point by design; reject defensively
		throw new Error("Guest sessions cannot set up the extension.");
	}

	const heldJwt = await networkToken();
	const before = await signedInNetwork();
	const sameAccount =
		before !== null &&
		before.networkId !== null &&
		before.networkId === claims.network_id &&
		(before.userId === null || before.userId === claims.user_id);
	if (!sameAccount) {
		// tear down any existing session under the OLD identity before replacing it
		await endInternal("setup", heldJwt);
	}
	// the old sign-in is over: its own session is signed out on the server,
	// unless it is the one being set up again
	if (!heldJwt || sessionIdOf(heldJwt) !== sessionIdOf(jwt)) {
		await listOwnSession(heldJwt);
		if (!sameAccount && heldJwt) {
			await endEarlierSessions(heldJwt, { held: true });
		}
	}
	if (!sameAccount) {
		await forgetSignIn();
	}

	// a new identity starts any migration afresh: a sign-in of its own needs
	// none, and a page's token is tried at once (migrateToOwnSignIn)
	await endMigrationState();
	await storeSignIn(jwt, { own, networkName });
	if ((await endEarlierSessions(jwt)) === "ended" && sameAccount) {
		await replaceEndedClient(jwt);
	}
	if (sameAccount) {
		// what the server says of its hosted proxies could not be read meanwhile
		followRenewal();
	}

	const user = await getUser();
	broadcast("USER_CHANGED", { user });
	return { user };
}

// SETUP with a sign-in code: the code is redeemed for a sign-in of the
// extension's own and checked before anything changes (utils/own-sign-in.ts);
// only then does it replace the old identity. A failure leaves the old one as
// it was and rejects with the code the page branches on. The redemption waits
// on the network outside the serialized operations; the swap is serialized.
async function setupWithCode(
	authCode: string,
	networkId: string | undefined,
	networkName: string | undefined,
): Promise<{ user: BridgeUser }> {
	const jwt = await redeemOwnSignIn(extensionApiClient(), authCode, networkId, ownSignInSettings);
	return serialize(() => setupInternal(jwt, networkName, true));
}

type RenewStatus = "renewed" | "no_session" | "signed_out";

// Renews the extension's own token now (POST /auth/network-refresh with that
// token): a fresh token of the same session, with the network's claims as
// they stand (a payment's Pro). Run serialized. A rejection is the server
// ending the sign-in, and the extension signs out locally. Rejects when the
// renewal did not come back (no answer, a server error): the token stays.
// Nothing reconnects: the live proxy authenticates with its signed proxy id,
// and every token consumer reads the token at call time.
async function renewInternal(): Promise<RenewStatus> {
	const jwt = await networkToken();
	if (!jwt) {
		return "no_session";
	}
	const renewal = await renewNetworkToken(extensionApiClient(), jwt);
	// the popup can sign out, or in, while the renewal is out: the answer is
	// about a token the extension no longer holds, and the one it holds now
	// is left as it is
	const current = await networkToken();
	if (current !== jwt) {
		return current ? "renewed" : "no_session";
	}
	if (renewal.kind === "rejected") {
		await endSignInInternal();
		return "signed_out";
	}

	// a renewal is the same sign-in: one of the extension's own stays its own
	// (the server can tag an untagged one with a session as it renews). App tabs
	// get USER_CHANGED from the storage.onChanged listener
	await storeSignIn(renewal.byJwt, { own: await isOwnSignIn(jwt) });
	await scheduleOwnSessionRenewal(renewal.byJwt);
	return "renewed";
}

// An older page's push of its fresh token after a payment or an upgrade
// (REFRESH_JWT). Adopting it would share the page's session again, so the
// extension renews its own token instead, which carries the same new claims,
// and answers refreshed: the page then does not fall back to SETUP {jwt}. A
// renewal that did not come back answers refreshed too; the token stays, and
// its alarm renews it later.
//
// Statuses (returned as data, not thrown, so the page can branch):
//   refreshed     — the extension renewed its own token, or will
//   no_session    — no token at hand, or the renewal found the sign-in
//                   ended and the extension signed out
//   wrong_network — the pushed token is another network's than the stored
//                   one; that is an account switch, which must go through
//                   SETUP's atomic teardown, so the page falls back to it
async function refreshJwtInternal(
	pushedJwt: string,
): Promise<{ status: "refreshed" | "no_session" | "wrong_network"; user?: BridgeUser }> {
	const claims = parseJwtClaims(pushedJwt);
	if (!claims) {
		throw new Error("Invalid token");
	}
	if (claims.guest_mode) {
		// same defensive stance as SETUP
		throw new Error("Guest sessions cannot refresh the extension.");
	}

	const jwt = await networkToken();
	if (!jwt) {
		return { status: "no_session" };
	}
	if (
		typeof claims.network_id !== "string" ||
		!claims.network_id ||
		jwtNetworkId(jwt) !== claims.network_id
	) {
		return { status: "wrong_network" };
	}

	try {
		if ((await renewInternal()) !== "renewed") {
			return { status: "no_session" };
		}
	} catch {
		// no answer: the token stays, and its renewal alarm tries again
	}
	return { status: "refreshed", user: await getUser() };
}

// The server ended the extension's sign-in (a renewal rejected: revoked in the
// account's Sessions, signed out, expired). Signed out locally the way the
// popup's own sign-out does (endFromPopup): the install's client goes with the
// identity (endInternal), then the identity, the popup's location pick, and
// the data and plan alerts' notifications and what they were posted for
// (SPEC.md P12; forgetInternal). The ended token can release
// nothing, so the client stays pending for the next sign-in's pass
// (utils/client-release.ts). Nothing is signed out on the server, which ended
// the session itself.
async function endSignInInternal(): Promise<void> {
	await endInternal("signed_out", null);
	await forgetInternal();
}

// The end of every sign-out: nothing of the sign-in is left. An open popup
// goes back to its sign-in (utils/use-sign-in.ts), and the ur.io tabs hear of
// it.
async function forgetInternal(): Promise<void> {
	await forgetSignIn();
	await chrome.storage.local.remove(STORAGE_KEY_SELECTED_LOCATION);
	await resetDataPlanAlerts().catch(() => {});
	await chrome.alarms.clear(OWN_SESSION_RENEW_ALARM);
	await endMigrationState();
	broadcast("USER_CHANGED", { user: null });
}

// Lists the session the extension signed in itself as an earlier one, to be
// signed out on the server (endEarlierSessions). With no token at hand its
// stored mark still names it. Not a session a page handed over, which is the
// page's, nor a token without a session_id, which cannot be signed out by id.
async function listOwnSession(heldJwt: string | null): Promise<void> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_OWN_SESSION_ID);
	const sessionId = stored[STORAGE_KEY_OWN_SESSION_ID];
	if (typeof sessionId !== "string" || sessionId === UNTAGGED_OWN_SESSION) {
		return;
	}
	if (heldJwt && sessionIdOf(heldJwt) !== sessionId) {
		return;
	}
	await addEarlierSession((await signedInNetwork())?.networkId ?? null, sessionId);
}

// Signs the extension's earlier sessions of `jwt`'s network out on the server
// (utils/own-sign-in.ts revokeSession), bounded, never failing what it is part
// of. `held` signs out the session of `jwt` too, last: a sign-out, or another
// account's setup. One that could not be signed out stays listed for a later
// try. ended: at least one was signed out, and none waits.
async function endEarlierSessions(
	jwt: string,
	options: { held?: boolean } = {},
): Promise<"none" | "ended" | "waiting"> {
	const heldSessionId = sessionIdOf(jwt);
	const sessionIds = await earlierSessionIds(jwtNetworkId(jwt));
	const end = (sessionId: string) => revokeSession(extensionApiClient(), jwt, sessionId, ownSignInSettings);
	const earlier = sessionIds.filter((sessionId) => sessionId !== heldSessionId);
	const answers = await Promise.all(earlier.map(end));
	const ended = earlier.filter((_, i) => answers[i]);
	let waiting = ended.length < earlier.length;
	if (options.held && heldSessionId && sessionIds.includes(heldSessionId)) {
		if (await end(heldSessionId)) {
			ended.push(heldSessionId);
		} else {
			waiting = true;
		}
	}
	if (0 < ended.length) {
		await removeEarlierSessions(ended);
	}
	return waiting ? "waiting" : 0 < ended.length ? "ended" : "none";
}

// Sets the renewal alarm of the extension's own sign-in at the point of
// `jwt`'s lifetime the sdk renews at (networkTokenRenewalTime: between 40% and
// 50% of it, drawn at random; now for a token past it or without an
// expiration), or clears it with no token.
async function scheduleOwnSessionRenewal(jwt: string | null): Promise<void> {
	if (!jwt) {
		await chrome.alarms.clear(OWN_SESSION_RENEW_ALARM);
		return;
	}
	await chrome.alarms.create(OWN_SESSION_RENEW_ALARM, {
		when: networkTokenRenewalTime(jwt, Date.now(), renewalDraw()),
	});
}

// At service worker start: a token without a renewal alarm gets one. An alarm
// already set is kept, a retry's among them: the worker starts as often as
// every minute (the health check's alarm), and must not move it.
async function ensureOwnSessionRenewal(): Promise<void> {
	// both read as the worker starts
	const [alarm, jwt] = await Promise.all([
		chrome.alarms.get(OWN_SESSION_RENEW_ALARM),
		networkToken(),
	]);
	if (alarm || !jwt) {
		return;
	}
	await scheduleOwnSessionRenewal(jwt);
}

// The renewal alarm fired: renew now. A renewal that did not come back is
// tried again after renewRetryMs, unless the identity changed meanwhile and
// set its own alarm.
function renewFromAlarm(): Promise<void> {
	return serialize(async () => {
		const jwt = await networkToken();
		try {
			if ((await renewInternal()) === "renewed") {
				followRenewal();
			}
		} catch {
			if (jwt && (await networkToken()) === jwt) {
				await chrome.alarms.create(OWN_SESSION_RENEW_ALARM, {
					when: Date.now() + ownSignInSettings.renewRetryMs,
				});
			}
		}
	});
}

// Whether `jwt` is a sign-in the extension made itself (its mark is stored).
async function isOwnSignIn(jwt: string): Promise<boolean> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_OWN_SESSION_ID);
	return stored[STORAGE_KEY_OWN_SESSION_ID] === ownSessionMark(jwt);
}

// ---- the migration to a session of the extension's own ---------------------
//
// An install from before the extension signed in itself holds ur.io's token
// (an older page's SETUP {jwt}, an older version's SET_JWT), so it shares
// ur.io's session, and ur.io's sign-out signs it out. Owner decision
// 2026-11-18, "Migrate automatically": at its next start the extension creates
// a sign-in code with the token it holds, redeems it for a session of its own,
// checks it as SETUP does (utils/own-sign-in.ts migrateOwnSignIn), and only
// then switches over. ur.io's session is left alone, never signed out. It runs
// once: a try that did not happen (the session cap, a token that ended, no
// answer) keeps the old token, which goes on working, and the next try waits on
// a backoff (OwnSignInSettings.migrationRetryMs, a few tries a day at most),
// from a state kept in storage so that a service worker starting every minute
// tries no more often, and on an alarm. A try is counted before it is made: one
// the worker does not finish counts as one that did not happen.
//
// An install that stored a token of its own session moves the same way
// (utils/network-credential.ts moveStoredSignIn lists that session): the token
// is exchanged for a new session's, which then signs the earlier one out. The
// install's client has a session of its own on the server and stays. An
// earlier session that could not be signed out keeps the tries going.

export type OwnSignInMigrationOutcome = "not_needed" | "waiting" | "migrated" | "failed";

async function loadMigrationState(): Promise<OwnSignInMigrationState | null> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_OWN_SIGN_IN_MIGRATION);
	const value = stored[STORAGE_KEY_OWN_SIGN_IN_MIGRATION] as Partial<OwnSignInMigrationState> | undefined;
	if (!value || typeof value.failures !== "number" || typeof value.nextAttemptAt !== "number") {
		return null;
	}
	return { failures: value.failures, nextAttemptAt: value.nextAttemptAt };
}

// No migration to come: its state and its alarm go.
async function endMigrationState(): Promise<void> {
	await chrome.storage.local.remove(STORAGE_KEY_OWN_SIGN_IN_MIGRATION);
	await chrome.alarms.clear(OWN_SIGN_IN_MIGRATION_ALARM);
}

// Whether the held sign-in is one to migrate: a member's sign-in of a network
// that the extension did not make itself, or whose session is to end.
async function needsOwnSignInMigration(jwt: string): Promise<boolean> {
	const claims = parseJwtClaims(jwt);
	if (!claims || claims.guest_mode || typeof claims.network_id !== "string" || !claims.network_id) {
		return false;
	}
	if (!(await isOwnSignIn(jwt))) {
		return true;
	}
	return (await earlierSessionIds(claims.network_id)).includes(sessionIdOf(jwt) ?? "");
}

// the try under way: a worker start and the alarm that come together share it
let migrationInFlight: Promise<OwnSignInMigrationOutcome> | null = null;

/**
 * The migration to a session of the extension's own, at the service worker's
 * start (background/index.ts) and on its alarm: a try now when one is due,
 * else nothing before the next try's time.
 */
export function migrateToOwnSignIn(): Promise<OwnSignInMigrationOutcome> {
	if (!migrationInFlight) {
		migrationInFlight = migrateToOwnSignInOnce().finally(() => {
			migrationInFlight = null;
		});
	}
	return migrationInFlight;
}

async function migrateToOwnSignInOnce(): Promise<OwnSignInMigrationOutcome> {
	const heldJwt = await networkToken();
	const exchange = heldJwt !== null && (await needsOwnSignInMigration(heldJwt));
	const earlier = heldJwt !== null && 0 < (await earlierSessionIds(jwtNetworkId(heldJwt))).length;
	if (!heldJwt || (!exchange && !earlier)) {
		await endMigrationState();
		return "not_needed";
	}
	const now = Date.now();
	const state = await loadMigrationState();
	if (!migrationDue(state, now) && state) {
		// a start between tries: the alarm brings the next one (an alarm the
		// browser dropped is set again)
		if (!(await chrome.alarms.get(OWN_SIGN_IN_MIGRATION_ALARM))) {
			await chrome.alarms.create(OWN_SIGN_IN_MIGRATION_ALARM, { when: state.nextAttemptAt });
		}
		return "waiting";
	}
	// counted before it is made
	const failures = (state?.failures ?? 0) + 1;
	const next: OwnSignInMigrationState = {
		failures,
		nextAttemptAt: now + migrationRetryDelayMs(failures, ownSignInSettings),
	};
	await chrome.storage.local.set({ [STORAGE_KEY_OWN_SIGN_IN_MIGRATION]: next });
	await chrome.alarms.create(OWN_SIGN_IN_MIGRATION_ALARM, { when: next.nextAttemptAt });

	let ownJwt = heldJwt;
	if (exchange) {
		try {
			ownJwt = await migrateOwnSignIn(extensionApiClient(), heldJwt, ownSignInSettings);
		} catch (err) {
			console.warn("The move to a sign-in of the extension's own did not happen; tried again later:", err);
			return "failed";
		}
	}
	const switched = !exchange || (await serialize(() => switchToOwnSignInInternal(heldJwt, ownJwt)));
	if (!switched) {
		// the popup signed out, or in, while the code was redeemed: the sign-in
		// is not used, and is signed out so the account's list does not keep it
		const sessionId = sessionIdOf(ownJwt);
		if (sessionId) {
			await revokeSession(extensionApiClient(), ownJwt, sessionId, ownSignInSettings);
		}
		// the identity it was for is gone: the next start looks afresh
		await endMigrationState();
		return "not_needed";
	}
	const ended = await serialize(async () => {
		const outcome = await endEarlierSessions(ownJwt);
		if (outcome === "ended") {
			await replaceEndedClient(ownJwt);
		}
		return outcome;
	});
	if (ended === "waiting") {
		return "failed";
	}
	await endMigrationState();
	return exchange ? "migrated" : "not_needed";
}

// The switch to the sign-in of the extension's own that the migration
// redeemed, in place of the token it still holds: the same network, so
// nothing is torn down. In place of a token of its own, that is all. In place
// of ur.io's, whose session is left alone, the install's client was made with
// ur.io's token and carries ur.io's session, whose sign-out deactivates it, so
// it is replaced by one made with the extension's own (replaceClient). Run
// serialized. False when the extension no longer holds `heldJwt`.
async function switchToOwnSignInInternal(heldJwt: string, ownJwt: string): Promise<boolean> {
	if ((await networkToken()) !== heldJwt) {
		return false;
	}
	if (await isOwnSignIn(heldJwt)) {
		await storeSignIn(ownJwt, { own: true });
		return true;
	}
	// marked before the switch, so a worker that stops between the two leaves
	// the client to the next connect to replace
	const record = await loadBridgeSession();
	if (record) {
		await saveBridgeSession({ ...record, replaceOnConnect: true });
	}
	// app tabs get USER_CHANGED from the storage listener
	await storeSignIn(ownJwt, { own: true });
	await replaceClient(ownJwt);
	return true;
}

// The session the install's client was made with is signed out. The server
// gives a hosted proxy a session of its own, so the client stays; one from
// before that went with the session, and is replaced now rather than at the
// next connect. A list that does not come back leaves it to the health check.
async function replaceEndedClient(jwt: string): Promise<void> {
	const record = await loadBridgeSession();
	const activeClientIds = record?.clientId ? await activeProxyClientIds(jwt) : null;
	if (record?.clientId && activeClientIds && !activeClientIds.has(record.clientId)) {
		await saveBridgeSession({ ...record, replaceOnConnect: true });
		await replaceClient(jwt);
	}
}

// Replaces the install's client, made with ur.io's token or ended with its
// session, and marked replaceOnConnect: while the browser is connected through
// it, a new one at its location is made with the extension's own token and
// applied, and it is removed (provisionClient, without giving the client back
// at the plan's cap: the browser stays on the client it has, and the next
// connect replaces it). Not connected, it is given back now, and the next
// connect makes one anew, unless the server refuses the network a hosted proxy
// (utils/hosted-proxies.ts): none could be made then, so the client stays for
// the connect after an upgrade to replace.
async function replaceClient(ownJwt: string): Promise<void> {
	const record = await loadBridgeSession();
	const storedClientId = await chromeStorageAdapter.getItem(STORAGE_KEY_CLIENT_ID);
	if (!record && !storedClientId) {
		return;
	}
	if (record && (await getSessionInfo()).connected) {
		try {
			await provisionClient(recordLocation(record), ownJwt, jwtNetworkId(ownJwt), { giveBack: false });
		} catch {
			// the browser stays on the client it has, for the next connect to replace
		}
		return;
	}
	if (isProRequired((await readHostedProxies(ownJwt)) ?? (await keptHostedProxies(jwtNetworkId(ownJwt))))) {
		return;
	}
	await addPendingReleaseClients(
		[record?.clientId, storedClientId].filter((id): id is string => Boolean(id)),
		await savedClientNetworkId(),
	);
	await clearBridgeSession();
	await chromeStorageAdapter.removeItem(STORAGE_KEY_CLIENT_ID);
	await clearFailedClient();
	await releaseBridgeClients([], [], ownJwt);
}

// The connect location a saved client's hosted device runs at, from its key.
function recordLocation(record: BridgeSessionRecord): ConnectLocation | undefined {
	const key = recordLocationKey(record);
	if (key === BEST_AVAILABLE_LOCATION_KEY) {
		return undefined;
	}
	try {
		return { connect_location_id: JSON.parse(key) as unknown } as ConnectLocation;
	} catch {
		return handedLocation(record.locationId);
	}
}

async function handleVerb(
	verb: string,
	payload: Record<string, unknown> | undefined,
	// the tab of the page that asks
	tabId?: number,
): Promise<unknown> {
	switch (verb) {
		case "PING": {
			return { version: chrome.runtime.getManifest().version, ...BRIDGE_CAPABILITIES };
		}
		case "GET_STATUS": {
			const [user, session] = await Promise.all([getUser(), getSessionInfo()]);
			return {
				version: chrome.runtime.getManifest().version,
				user,
				session,
				// out of data, this extension holds the browser's traffic
				// (utils/proxy-health.ts); an older one went direct with its kill
				// switch off, so a page says which one it talks to
				outOfDataHeld: true,
				// connected, this extension holds the browser's traffic at its
				// proxy, also when the proxy stops answering, and has no kill
				// switch (owner, 2026-12-16; utils/proxy-manager.ts). An older one
				// sent killSwitch and went direct with it off, so a page says
				// which one it talks to.
				connectedHeld: true,
			};
		}
		case "GET_USER": {
			return { user: await getUser() };
		}
		case "GET_SESSION": {
			return { session: await getSessionInfo() };
		}
		case "SETUP": {
			const networkName =
				typeof payload?.networkName === "string" ? payload.networkName : undefined;
			const authCode = payload?.authCode;
			if (typeof authCode === "string" && authCode) {
				const networkId =
					typeof payload?.networkId === "string" && payload.networkId
						? payload.networkId
						: undefined;
				// the extension's token never crosses into the page: the answer
				// is the user alone
				const { user } = await setupWithCode(authCode, networkId, networkName);
				return { user };
			}
			// an older page hands over its own token, and the extension shares
			// the page's session
			const jwt = payload?.jwt;
			if (typeof jwt !== "string" || !jwt) {
				throw new Error("Missing jwt");
			}
			return await serialize(() => setupInternal(jwt, networkName, false));
		}
		case "RENEW_SESSION": {
			// serialized so a renewal cannot interleave with a SETUP/DISCONNECT
			// that is swapping the stored identity underneath it
			const status = await serialize(() => renewInternal());
			if (status === "renewed") {
				followRenewal();
			}
			return { status };
		}
		case "REFRESH_JWT": {
			const jwt = payload?.byJwt;
			if (typeof jwt !== "string" || !jwt) {
				throw new Error("Missing byJwt");
			}
			// serialized like RENEW_SESSION
			const answer = await serialize(() => refreshJwtInternal(jwt));
			if (answer.status === "refreshed") {
				followRenewal();
			}
			return answer;
		}
		case "PRO_SIGN_IN": {
			return await proSignIn(payload?.haveNetworkId, tabId);
		}
		case "PRO_PURCHASE": {
			// answered at once: the page never waits for what comes of it
			followProPurchase(payload?.networkId, payload?.state).catch((err) => {
				console.error("Failed to follow a purchase of Pro:", err);
			});
			return { status: "ok" };
		}
		case "CONNECT": {
			const locationId = typeof payload?.locationId === "string" ? payload.locationId : null;
			// an older page sends no connect options: provision with the kept ones
			const performanceProfile = payloadPerformanceProfile(payload);
			const outcome = await serialize(async () => {
				if (performanceProfile !== undefined) {
					await storePerformanceProfile(performanceProfile);
				}
				return connectFromPage(locationId);
			});
			if (!outcome.ok) {
				const err = new Error(outcome.error) as Error & { code?: string };
				err.code = outcome.code;
				throw err;
			}
			return { session: outcome.session };
		}
		case "DISCONNECT": {
			return { session: await serialize(() => disconnectInternal()) };
		}
		case "GET_GEO_SYNC": {
			// the app asks on connect whether it should be pushing provider
			// locations for the geolocation override
			return { enabled: await getGeoSyncEnabled() };
		}
		case "SET_PROVIDER_LOCATIONS": {
			const position = await storeProviderLocations(payload?.locations);
			return { applied: position !== null };
		}
		case "SET_LOCATION": {
			// The app changed the connect location. The hosted device was already
			// re-routed by the app over the device-rpc (no proxy reconnect), so the
			// extension only needs to reflect it — UNLESS it isn't connected, in
			// which case a location change means "connect here."
			const locationId = typeof payload?.locationId === "string" ? payload.locationId : null;
			const name = typeof payload?.name === "string" ? payload.name : undefined;
			const session = await getSessionInfo();
			if (!session.connected) {
				const outcome = await serialize(() => connectFromPage(locationId, name));
				if (!outcome.ok) {
					const err = new Error(outcome.error) as Error & { code?: string };
					err.code = outcome.code;
					throw err;
				}
				return { session: outcome.session, applied: "connected" };
			}
			// connected: update the stored/displayed location only — do NOT
			// re-provision (that would reconnect the proxy)
			await persistLocation(locationId, name);
			return { session: await getSessionInfo(), applied: "display" };
		}
		case "SET_PERFORMANCE_PROFILE": {
			// The page's connect options changed (or it just linked): keep them
			// for the next client this extension provisions. A live device
			// already got the change from the page over the device-rpc, so nothing
			// reconnects. Serialized so a CONNECT or SET_LOCATION sent after it
			// provisions with it.
			const performanceProfile = parsePerformanceProfile(payload?.performanceProfile);
			return { stored: await serialize(() => storePerformanceProfile(performanceProfile)) };
		}
		default: {
			throw new Error(`Unknown verb: ${verb}`);
		}
	}
}

// The connect options a request carries: undefined when it carries none (an
// older page), else the wire profile. Throws on an invalid one before the
// request changes anything.
function payloadPerformanceProfile(
	payload: Record<string, unknown> | undefined,
): PerformanceProfile | null | undefined {
	return payload?.performanceProfile === undefined
		? undefined
		: parsePerformanceProfile(payload.performanceProfile);
}

// A page's connect. The popup shows, and connects at, the location the page
// connected: one the user picks in the popup meanwhile is newer and stays, and
// the stored one stays when it is the same, since it may hold what the page
// does not send (a CONNECT sends no name). Run serialized.
async function connectFromPage(locationId: string | null, name?: string): Promise<ConnectOutcome> {
	const location = handedLocation(locationId);
	const storedKey = async () => connectLocationKey(await storedSelectedLocation());
	const before = await storedKey();
	const outcome = await connectInternal(location);
	if (outcome.ok && before !== connectLocationKey(location) && (await storedKey()) === before) {
		await persistLocation(locationId, name);
	}
	return outcome;
}

// Persist the current location so the popup and the saved client stay in
// sync, without touching the proxy connection: the hosted device runs at it
// now (an app moved it over the device-rpc). `selected_connect_location` is
// the popup's own display key (see ConnectScreen).
//
// A client that was moved to a device was not made with it (deviceSent): its
// hosted device, made again while no page is open, starts where the client was
// made for. So the next connect at the device makes one for it.
async function persistLocation(locationId: string | null, name?: string): Promise<void> {
	const location = handedLocation(locationId);
	const locationKey = connectLocationKey(location);
	const record = await loadBridgeSession();
	if (record) {
		await saveBridgeSession({
			...record,
			locationId: connectLocationPageId(location),
			locationKey,
			deviceSent: record.deviceSent === true && recordLocationKey(record) === locationKey,
		});
	}
	if (location) {
		await chrome.storage.local.set({
			[STORAGE_KEY_SELECTED_LOCATION]: { ...location, ...(name ? { name } : {}) },
		});
	} else {
		await chrome.storage.local.remove(STORAGE_KEY_SELECTED_LOCATION);
	}
	// nudge the popup (if open) to re-read its displayed location
	chrome.runtime.sendMessage({ type: "LOCATION_UPDATED", locationId, name }).catch(() => {});
}

// Whether any ur.io app tab is attached to the bridge (so it holds a live
// DeviceRemote that can change the hosted device's location over the device-rpc
// without a proxy reconnect).
export function hasConnectedApp(): boolean {
	return ports.size > 0;
}

// Scenario 1: the user changed location in the EXTENSION. If an app is attached,
// delegate the change to its DeviceRemote (device-rpc → the hosted device
// re-routes and every attached remote gets connectLocationChange — no proxy
// reconnect and no new client). Returns delegated=true when the app will apply
// it; delegated=false tells the caller (popup) to connect at the location the
// normal way, which replaces the install's client.
// The pick carries the time it was made (pickedAt, epoch ms): every ur.io tab
// records it as the page's newest location choice, and a tab that runs it late
// (a frozen background tab) must not let it replace a choice made after it.
// Only a session a page can attach a device to is delegated, the session the
// page's hostedDeviceSessionKey accepts (standard, with a hosted instance): a
// session without an instance has no device for a page to move.
// And only with what a connect elsewhere needs (connectInternal): the token at
// hand, and a client of the signed-in network. Without the token the popup's
// own connect then asks for the sign-in, and the browser stays where it is.
// `locationId` is an id of utils/connect-location-key.ts handedLocationId.
export async function handleExtensionLocationChange(
	locationId: string | null,
	name?: string,
): Promise<{ delegated: boolean }> {
	const pickedAt = Date.now();
	// an id that names no location is refused before anything changes
	handedLocation(locationId);
	const session = await getSessionInfo();
	if (
		!session.connected ||
		session.mode !== "standard" ||
		!session.instanceId ||
		ports.size === 0
	) {
		return { delegated: false };
	}
	const jwt = await networkToken();
	const clientNetworkId = (await loadBridgeSession())?.networkId;
	if (!jwt || (clientNetworkId && clientNetworkId !== (await signedInNetworkId()))) {
		return { delegated: false };
	}
	await persistLocation(locationId, name);
	broadcast("APPLY_LOCATION", { locationId, name: name ?? null, pickedAt });
	return { delegated: true };
}

// The popup's requests (utils/connection-manager.ts, through background/index.ts):
// the same serialized operations the page's verbs run.
export function connectFromPopup(location: ConnectLocation | undefined): Promise<ConnectOutcome> {
	return serialize(() => connectInternal(location));
}

export function disconnectFromPopup(): Promise<BridgeSessionInfo> {
	return serialize(() => disconnectInternal());
}

// logout: the client goes with the identity, released with the identity's
// token, and then the extension's own session is signed out on the server
// while the token is still at hand, so the account's Sessions list does not
// keep a signed-out extension. With no token both wait for the network's next
// sign-in here. The data and plan alerts' notifications go too (SPEC.md P12).
export function endFromPopup(): Promise<BridgeSessionInfo> {
	return serialize(async () => {
		const jwt = await networkToken();
		try {
			return await endInternal("logout", jwt);
		} finally {
			await listOwnSession(jwt);
			if (jwt) {
				await endEarlierSessions(jwt, { held: true });
			}
			await forgetInternal();
		}
	});
}

// The popup's code sign-in, and SSO's (background/index.ts): the same sign-in
// of the extension's own as SETUP with a code, of any network. Never rejects:
// a refusal answers with its code, which the popup words
// (utils/code-sign-in.ts). The popup sees the sign-in in storage
// (utils/use-sign-in.ts); it never gets the token.
export async function signInWithCode(authCode: string): Promise<CodeSignInAnswer> {
	try {
		await setupWithCode(authCode, undefined, undefined);
		return { success: true };
	} catch (err) {
		const failure = err as { message?: unknown; code?: unknown } | null;
		return {
			success: false,
			code: typeof failure?.code === "string" ? failure.code : undefined,
			error: typeof failure?.message === "string" ? failure.message : undefined,
		};
	}
}

export function sessionForPopup(): Promise<BridgeSessionInfo> {
	return getSessionInfo();
}

// The proxy as the popup shows it (utils/connection-manager.ts): whether the
// browser sends through this extension's proxy, who holds the setting, and the
// saved connect intent.
export async function proxyViewForPopup(): Promise<ProxyView> {
	const [state, reading, stored] = await Promise.all([
		proxyManager.getActualProxyState(),
		proxyManager.readControl(),
		chrome.storage.local.get("proxy_enabled"),
	]);
	proxyManager.syncState(state);
	return { enabled: state.enabled, control: reading.control, intent: Boolean(stored.proxy_enabled) };
}

// An older version kept a pool of hosted proxies behind a PAC script
// (Chromium) or a listener (Firefox). On upgrade a connected pool is replaced
// by the install's one client at the popup's last pick, and every pool client
// is released. A failed connect leaves the pool as it is, for the next start.
// Only this extension's own PAC script is its pool: another extension's
// (getActualProxyState reports none) is never connected over. A pool the server
// refuses because the network needs Pro is taken off like any proxy
// (refuseForPro) and stays the network's: nothing could be made in its place.
export async function migrateLegacyMultiIp(): Promise<void> {
	const legacyClientIds = await storedMultiClientIds();
	const stored = await chrome.storage.local.get(["proxy_enabled", MULTI_IP_SLOTS_KEY]);
	const state = await proxyManager.getActualProxyState();
	const poolConnected =
		(state.enabled && state.mode === "pac") ||
		(Boolean(stored.proxy_enabled) && typeof stored[MULTI_IP_SLOTS_KEY] === "string");
	if (legacyClientIds.length === 0 && !poolConnected) return;

	await serialize(async () => {
		if (poolConnected) {
			await connectInternal(await storedSelectedLocation());
			return;
		}
		if (isProRequired(await keptHostedProxies(await signedInNetworkId()))) {
			return;
		}
		await releaseLegacyPool(await networkToken(), (await loadBridgeSession())?.clientId ?? null);
	});
}

function broadcast(event: string, payload: unknown): void {
	for (const port of ports) {
		try {
			port.postMessage({ dir: "event", event, payload });
		} catch {
			ports.delete(port);
		}
	}
}

export function initBridge(): void {
	chrome.runtime.onConnect.addListener((port) => {
		if (port.name !== BRIDGE_PORT_NAME) return;
		// the ur.io app's top frame only (utils/origins.ts): exact origin, no
		// dev origin in a release build
		if (!isAllowedSender(port.sender, DEV_BUILD)) {
			try {
				port.disconnect();
			} catch {
				// ignore
			}
			return;
		}

		ports.add(port);
		port.onDisconnect.addListener(() => {
			ports.delete(port);
		});
		port.onMessage.addListener((msg: PortRequestFrame) => {
			if (!msg || msg.id == null || typeof msg.verb !== "string") return;
			// every verb, SETUP's account change and CONNECT included, is checked
			// against the sender again
			if (!isAllowedSender(port.sender, DEV_BUILD)) return;
			handleVerb(msg.verb, msg.payload as Record<string, unknown> | undefined, port.sender?.tab?.id)
				.then((data) => {
					try {
						port.postMessage({ dir: "res", id: msg.id, ok: true, data });
					} catch {
						// port gone
					}
				})
				.catch((err: Error & { code?: string }) => {
					try {
						port.postMessage({
							dir: "res",
							id: msg.id,
							ok: false,
							error: err?.message ?? "error",
							code: err?.code,
						});
					} catch {
						// port gone
					}
				});
		});
	});

	chrome.alarms.onAlarm.addListener((alarm) => {
		if (alarm.name === RENEW_ALARM) {
			// an older version's renewal: nothing to renew, and no new client
			chrome.alarms.clear(RENEW_ALARM).catch(() => {});
		}
		if (alarm.name === OWN_SESSION_RENEW_ALARM) {
			renewFromAlarm().catch(() => {});
		}
		if (alarm.name === OWN_SIGN_IN_MIGRATION_ALARM) {
			migrateToOwnSignIn().catch(() => {});
		}
		if (alarm.name === HOSTED_PROXIES_ALARM) {
			refreshHostedProxies().catch(() => {});
		}
	});

	// the tab the Pro step opened is gone: no other tab gets its sign-in code.
	// chrome.tabs events need no permission
	chrome.tabs?.onRemoved?.addListener((tabId) => {
		proTabClosed(tabId).catch(() => {});
	});

	// the worker starts: its own sign-in keeps a renewal alarm
	ensureOwnSessionRenewal().catch(() => {});
	// and a proxy that came off for Pro is still said, with its next read set
	ensureHostedProxiesRead().catch(() => {});

	// USER_CHANGED for every identity change, whichever surface caused it
	// (popup login, bridge SETUP, a renewal), and the renewal alarm
	// set for the identity's token, or cleared without one
	chrome.storage.onChanged.addListener((changes, area) => {
		const token = area === "session" ? changes[STORAGE_KEY_NETWORK_TOKEN] : undefined;
		if (token || (area === "local" && changes[STORAGE_KEY_SIGNED_IN_NETWORK])) {
			getUser()
				.then((user) => broadcast("USER_CHANGED", { user }))
				.catch(() => {});
		}
		if (token) {
			const jwt = token.newValue;
			scheduleOwnSessionRenewal(typeof jwt === "string" && jwt ? jwt : null).catch(() => {});
		}
		if (area !== "local") return;
		// the popup owns the geolocation override toggle; app tabs learn about it
		// here so they can start or stop pushing provider locations
		if (changes[STORAGE_KEY_GEO_ENABLED]) {
			broadcast("GEO_SYNC_CHANGED", {
				enabled: changes[STORAGE_KEY_GEO_ENABLED].newValue === true,
			});
		}
	});
}
