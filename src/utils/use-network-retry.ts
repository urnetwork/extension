// The popup's network retry (utils/network-retry.ts): the browser's network
// events feed it while the popup is open. `failed` is the state that shows
// Retry, `connected` a connect that succeeded, and `retry` what Retry does.
// The returned reset is for the user's own Retry, which starts the count over.
import { useCallback, useEffect, useRef } from "react";
import { NetworkRetry } from "./network-retry";

// The Network Information API, where the browser has it (Chrome, Edge): its
// change event reports a new connection type or estimated speed.
type NavigatorConnection = {
	connection?: {
		addEventListener?: (type: "change", listener: () => void) => void;
		removeEventListener?: (type: "change", listener: () => void) => void;
	};
};

export function useNetworkRetry(failed: boolean, connected: boolean, retry: () => void): { reset: () => void } {
	const failedRef = useRef(failed);
	failedRef.current = failed;
	const retryRef = useRef(retry);
	retryRef.current = retry;
	const networkRetryRef = useRef<NetworkRetry | null>(null);

	useEffect(() => {
		const networkRetry = new NetworkRetry({
			retry: () => retryRef.current(),
			failed: () => failedRef.current,
			online: () => navigator.onLine !== false,
		});
		networkRetryRef.current = networkRetry;
		const changed = () => networkRetry.changed();
		window.addEventListener("online", changed);
		window.addEventListener("offline", changed);
		const connection = (navigator as Navigator & NavigatorConnection).connection;
		connection?.addEventListener?.("change", changed);
		return () => {
			window.removeEventListener("online", changed);
			window.removeEventListener("offline", changed);
			connection?.removeEventListener?.("change", changed);
			networkRetry.destroy();
			networkRetryRef.current = null;
		};
	}, []);

	// a success starts the count over; any state but failed drops a waiting retry
	useEffect(() => {
		if (connected) {
			networkRetryRef.current?.reset();
		} else if (!failed) {
			networkRetryRef.current?.cancel();
		}
	}, [failed, connected]);

	const reset = useCallback(() => networkRetryRef.current?.reset(), []);
	return { reset };
}
