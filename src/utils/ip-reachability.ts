// What the popup's ip check is about (popup/components/ConnectScreen.tsx): the
// connection it was read on.
//
// The check is the popup's own sign that the proxy carries no traffic while the
// background still says it is set: it answers, over and over, from outside the
// network. The warning is about the proxy it was counted on, so it ends, and the
// count with it, as soon as that proxy is not active: at a disconnect, a new
// connect, or another extension's proxy.
//
// The address it read is also that connection's, and goes when the address
// changes (addressChanged).
import type { ConnectionStatus } from "./connection-manager";

export type IpReachability = {
	// the checks in a row that answered from outside the network
	failures: number;
	// the popup warns
	unreachable: boolean;
};

export const REACHABLE: IpReachability = { failures: 0, unreachable: false };

// checks in a row before the popup warns: one or two can be a check that the
// browser sent before the proxy applied
const FAILURES_BEFORE_WARNING = 3;

// the proxy is set, and the browser sends through it
function proxyActive(status: ConnectionStatus): boolean {
	return status === "connected" || status === "waiting" || status === "client_limit";
}

/** After the status changed, or was read again. */
export function reachabilityAtStatus(state: IpReachability, status: ConnectionStatus): IpReachability {
	return proxyActive(status) ? state : REACHABLE;
}

/** After an ip check answered, from inside the network or not. */
export function reachabilityAfterIpCheck(
	state: IpReachability,
	status: ConnectionStatus,
	connectedToNetwork: boolean,
): IpReachability {
	if (!proxyActive(status) || connectedToNetwork) return REACHABLE;
	const failures = state.failures + 1;
	return { failures, unreachable: FAILURES_BEFORE_WARNING <= failures };
}

// Whose address the browser shows: the proxy's, its own, or another's (another
// extension's proxy, or policy's). null before the popup knows, and while a
// connect is in progress.
function addressOf(status: ConnectionStatus): "proxy" | "own" | "other" | null {
	switch (status) {
		case "connected":
		case "waiting":
		case "out_of_balance":
		case "client_limit":
			return "proxy";
		case "idle":
		case "error":
			return "own";
		case "blocked":
			return "other";
		case "loading":
		case "connecting":
			return null;
	}
}

/**
 * Whether the browser's address is another one once the status moved: the proxy
 * came, went or was replaced. Not as the popup opens, which reads the address
 * meanwhile, and not while a connect is in progress.
 */
export function addressChanged(from: ConnectionStatus, to: ConnectionStatus): boolean {
	if (from === "loading" || addressOf(to) === null) return false;
	return addressOf(from) !== addressOf(to);
}
