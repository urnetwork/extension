import { useCallback, useEffect, useState } from "react";
import {
	HOSTED_PROXIES_ENDED_MESSAGE,
	HOSTED_PROXIES_MESSAGE,
	NO_HOSTED_PROXIES_VIEW,
	STORAGE_KEY_HOSTED_PROXIES,
	STORAGE_KEY_HOSTED_PROXIES_ENDED,
	STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY,
	closeGraceNotice,
	hostedProxiesEndedSeen,
	hostedProxiesView,
	type HostedProxiesView,
} from "./hosted-proxies";

// What the popup shows about hosted proxies being part of Pro
// (utils/hosted-proxies.ts). It opens to what is kept, and asks the background
// for the server's word when it opens and each time it comes back into view: the
// extension's page stays open in its tab while the user gets Pro in another.
// Every change of what is kept shows at once. Nothing kept is nothing shown.

const KEYS = [
	STORAGE_KEY_HOSTED_PROXIES,
	STORAGE_KEY_HOSTED_PROXIES_ENDED,
	STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY,
];

function visible(): boolean {
	return document.visibilityState === "visible";
}

/**
 * Tells `onView` what to show, now and at every change, until the function it
 * returns is called. While it shows, in view, that the proxy came off, the
 * toolbar badge that said so goes.
 */
export function watchHostedProxies(onView: (view: HostedProxiesView) => void): () => void {
	let stopped = false;
	let ended = false;
	const markSeen = () => {
		if (ended && visible()) hostedProxiesEndedSeen().catch(() => {});
	};
	const show = () => {
		hostedProxiesView().then(
			(view) => {
				if (stopped) return;
				({ ended } = view);
				onView(view);
				markSeen();
			},
			() => {
				// unread: nothing is said that is not known
			},
		);
	};
	const ask = () => {
		chrome.runtime.sendMessage({ type: HOSTED_PROXIES_MESSAGE }).then(show, show);
	};

	const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
		if (area === "local" && KEYS.some((key) => key in changes)) show();
	};
	const onVisibilityChange = () => {
		if (!visible()) return;
		markSeen();
		ask();
	};
	// the background asks before it opens the extension's page to say that the
	// proxy came off: this one says it
	const onMessage = (message: unknown, _sender: unknown, sendResponse: (response: unknown) => void) => {
		if ((message as { type?: unknown } | null)?.type !== HOSTED_PROXIES_ENDED_MESSAGE) return;
		sendResponse({ shown: visible() });
	};
	chrome.storage.onChanged.addListener(onStorageChanged);
	chrome.runtime.onMessage.addListener(onMessage);
	document.addEventListener("visibilitychange", onVisibilityChange);

	show();
	ask();
	return () => {
		stopped = true;
		chrome.storage.onChanged.removeListener(onStorageChanged);
		chrome.runtime.onMessage.removeListener(onMessage);
		document.removeEventListener("visibilitychange", onVisibilityChange);
	};
}

export function useHostedProxies(): { view: HostedProxiesView; closeGrace: () => void } {
	const [view, setView] = useState<HostedProxiesView>(NO_HOSTED_PROXIES_VIEW);

	useEffect(() => watchHostedProxies(setView), []);

	const closeGrace = useCallback(() => {
		setView((current) => ({ ...current, graceEndTime: null }));
		closeGraceNotice().catch(() => {});
	}, []);

	return { view, closeGrace };
}
