// The extension's sign-in: the network token, and whose it is.
//
// The network token (by_jwt) acts for the whole network, so it is held for the
// browser's session only, as the sdk holds the apps' (its
// SessionOnlyNetworkCredential): in chrome.storage.session, which the browser
// keeps in memory, shows no content script, and empties when it restarts and
// when the extension is updated. The service worker stopping keeps it.
//
// What is stored is who is signed in (SignedInNetwork: ids and a name, nothing
// that signs in), so the extension stays signed in past a restart. The
// install's hosted proxy goes on working then: it authenticates with its own
// signed proxy id (bridge/session.ts), which opens that one proxy and nothing
// else. Whatever asks the server about the account needs the person to sign in
// again (own-sign-in.ts SIGN_IN_REQUIRED).
//
// Nothing else in the extension reads or writes the token. The background
// signs in and out; the popup reads who is signed in (use-sign-in.ts), and
// forgets the sign-in itself at a sign-out the background did not answer.
import { parseJwtClaims } from "./jwt-claims";
import { STORAGE_KEY_OWN_SESSION_ID, ownSessionMark, sessionIdOf } from "./own-sign-in";

// chrome.storage.session
export const STORAGE_KEY_NETWORK_TOKEN = "by_jwt";
// chrome.storage.local
export const STORAGE_KEY_SIGNED_IN_NETWORK = "signed_in_network";
export const STORAGE_KEY_EARLIER_SESSIONS = "earlier_sessions";

// What older versions kept in chrome.storage.local: the token, its network's
// name, and a sign-in code. Moved or dropped at the first start (moveStoredSignIn).
const OLD_STORED_KEYS = ["by_jwt", "network_name", "sso_code"];

// how long an earlier session is worth signing out: the 30 days a network
// token lives, after which the server has ended it
const EARLIER_SESSION_MS = 30 * 24 * 60 * 60 * 1000;

export type SignedInNetwork = {
	networkId: string | null;
	userId: string | null;
	networkName: string | null;
	guestMode: boolean;
};

// A session the extension signed in itself and no longer uses, to be signed
// out on the server by the next token of its network (bridge/background.ts
// endEarlierSessions).
type EarlierSession = { networkId: string; sessionId: string; since: number };

function text(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

// ---- the token and whose it is ---------------------------------------------

/** The network token, or null: signed out, or not signed in again since the browser started. */
export async function networkToken(): Promise<string | null> {
	await moveStoredSignIn();
	const held = await chrome.storage.session.get(STORAGE_KEY_NETWORK_TOKEN);
	return text(held[STORAGE_KEY_NETWORK_TOKEN]);
}

/** Who is signed in, with or without a token at hand; null when signed out. */
export async function signedInNetwork(): Promise<SignedInNetwork | null> {
	await moveStoredSignIn();
	return storedNetwork();
}

async function storedNetwork(): Promise<SignedInNetwork | null> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_SIGNED_IN_NETWORK);
	return (stored[STORAGE_KEY_SIGNED_IN_NETWORK] as SignedInNetwork | undefined) ?? null;
}

/** The popup's reading: who is signed in, and whether the token is at hand. */
export async function readSignIn(): Promise<{ signedIn: boolean; tokenHeld: boolean }> {
	const [network, held] = await Promise.all([
		storedNetwork(),
		chrome.storage.session.get(STORAGE_KEY_NETWORK_TOKEN),
	]);
	return { signedIn: network !== null, tokenHeld: text(held[STORAGE_KEY_NETWORK_TOKEN]) !== null };
}

// Whose `byJwt` is. Its own network name comes first, then the one handed over
// with it, then the one known for the same network.
function networkOf(
	byJwt: string,
	networkName: string | null,
	before: SignedInNetwork | null,
): SignedInNetwork {
	const claims = parseJwtClaims(byJwt);
	const networkId = text(claims?.network_id);
	return {
		networkId,
		userId: text(claims?.user_id),
		networkName:
			text(claims?.network_name) ??
			networkName ??
			(before && before.networkId === networkId ? before.networkName : null),
		guestMode: Boolean(claims?.guest_mode),
	};
}

/**
 * Holds `byJwt` as the extension's sign-in. `own` marks a sign-in the
 * extension made itself (STORAGE_KEY_OWN_SESSION_ID), whose session it signs
 * out in the end; a token a page handed over is the page's session.
 */
export async function storeSignIn(
	byJwt: string,
	options: { own: boolean; networkName?: string },
): Promise<void> {
	const network = networkOf(byJwt, text(options.networkName), await signedInNetwork());
	const stored: Record<string, unknown> = { [STORAGE_KEY_SIGNED_IN_NETWORK]: network };
	if (options.own) {
		stored[STORAGE_KEY_OWN_SESSION_ID] = ownSessionMark(byJwt);
	} else {
		await chrome.storage.local.remove(STORAGE_KEY_OWN_SESSION_ID);
	}
	await chrome.storage.local.set(stored);
	await chrome.storage.session.set({ [STORAGE_KEY_NETWORK_TOKEN]: byJwt });
}

/** Signed out: the token and who was signed in are gone. */
export async function forgetSignIn(): Promise<void> {
	await chrome.storage.session.remove(STORAGE_KEY_NETWORK_TOKEN);
	await chrome.storage.local.remove([
		STORAGE_KEY_SIGNED_IN_NETWORK,
		STORAGE_KEY_OWN_SESSION_ID,
		...OLD_STORED_KEYS,
	]);
}

let moving: Promise<void> | null = null;

/**
 * An older version's stored sign-in: its token is taken out of
 * chrome.storage.local, before anything else reads it, and held as this
 * version holds one. At the background's start, and before every read, so no
 * order of events leaves one behind. The session of a sign-in the extension
 * made itself is listed as an earlier one: the extension moves to a new
 * session and signs that one out (bridge/background.ts migrateToOwnSignIn).
 */
export function moveStoredSignIn(): Promise<void> {
	moving ??= moveStoredSignInOnce().finally(() => {
		moving = null;
	});
	return moving;
}

async function moveStoredSignInOnce(): Promise<void> {
	const stored = await chrome.storage.local.get([...OLD_STORED_KEYS, STORAGE_KEY_OWN_SESSION_ID]);
	if (!OLD_STORED_KEYS.some((key) => key in stored)) return;
	try {
		const byJwt = text(stored.by_jwt);
		const held = await chrome.storage.session.get(STORAGE_KEY_NETWORK_TOKEN);
		if (byJwt && !text(held[STORAGE_KEY_NETWORK_TOKEN])) {
			// held last: a worker that stops in between starts over
			const network = networkOf(byJwt, text(stored.network_name), null);
			await chrome.storage.local.set({ [STORAGE_KEY_SIGNED_IN_NETWORK]: network });
			const sessionId = sessionIdOf(byJwt);
			if (sessionId && sessionId === stored[STORAGE_KEY_OWN_SESSION_ID]) {
				await addEarlierSession(network.networkId, sessionId);
			}
			await chrome.storage.session.set({ [STORAGE_KEY_NETWORK_TOKEN]: byJwt });
		}
	} finally {
		// also when the move failed: a sign-in is lost, never left stored
		await chrome.storage.local.remove(OLD_STORED_KEYS);
	}
}

// ---- the sessions still to be signed out -----------------------------------

async function earlierSessions(): Promise<EarlierSession[]> {
	const stored = await chrome.storage.local.get(STORAGE_KEY_EARLIER_SESSIONS);
	const sessions = (stored[STORAGE_KEY_EARLIER_SESSIONS] as EarlierSession[] | undefined) ?? [];
	const oldest = Date.now() - EARLIER_SESSION_MS;
	return sessions.filter((session) => oldest < session.since);
}

async function storeEarlierSessions(sessions: EarlierSession[]): Promise<void> {
	if (sessions.length === 0) {
		await chrome.storage.local.remove(STORAGE_KEY_EARLIER_SESSIONS);
		return;
	}
	await chrome.storage.local.set({ [STORAGE_KEY_EARLIER_SESSIONS]: sessions });
}

/** The earlier sessions of `networkId` that are still to be signed out. */
export async function earlierSessionIds(networkId: string | null): Promise<string[]> {
	return (await earlierSessions())
		.filter((session) => session.networkId === networkId)
		.map((session) => session.sessionId);
}

export async function addEarlierSession(networkId: string | null, sessionId: string): Promise<void> {
	const sessions = await earlierSessions();
	if (!networkId || sessions.some((session) => session.sessionId === sessionId)) return;
	await storeEarlierSessions([...sessions, { networkId, sessionId, since: Date.now() }]);
}

export async function removeEarlierSessions(sessionIds: string[]): Promise<void> {
	await storeEarlierSessions(
		(await earlierSessions()).filter((session) => !sessionIds.includes(session.sessionId)),
	);
}
