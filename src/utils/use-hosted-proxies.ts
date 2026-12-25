import { useCallback, useEffect, useRef, useState } from "react";
import {
	HOSTED_PROXIES_ENDED_MESSAGE,
	HOSTED_PROXIES_MESSAGE,
	NO_HOSTED_PROXIES_VIEW,
	STORAGE_KEY_HOSTED_PROXIES,
	STORAGE_KEY_HOSTED_PROXIES_ASKED,
	STORAGE_KEY_HOSTED_PROXIES_ENDED,
	STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY,
	closeGraceNotice,
	hostedProxiesEndedSeen,
	hostedProxiesView,
	type HostedProxiesView,
} from "./hosted-proxies";
import { signedInNetwork } from "./network-credential";
import {
	OPEN_PRO_MESSAGE,
	STORAGE_KEY_PRO_PURCHASE,
	STORAGE_KEY_PRO_STEP_NOT_NOW,
	sayNotPaid,
	showProStepAgain,
	skipProStep,
} from "./pro-step";

// What the popup shows about hosted proxies being part of Pro
// (utils/hosted-proxies.ts). It opens to what is kept, and asks the background
// for the server's word when it opens, each time it comes back into view (the
// extension's page stays open in its tab while the user gets Pro in another),
// and every few seconds in view while a purchase is waited for. Every change of
// what is kept shows at once. Nothing kept is nothing shown.
//
// A sign-in waits here for the first word about its network, so that Connect
// does not show for a moment before the Pro step takes its place: once for each
// sign-in, and never for longer than the read's deadline. After that a read
// that failed counts as failed, and keeps nobody from Connect.

/** How long the popup waits for the plan before it counts the read as failed. */
export const HOSTED_PROXIES_READ_DEADLINE_MS = 3_000;

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const KEYS = [
	STORAGE_KEY_HOSTED_PROXIES,
	STORAGE_KEY_HOSTED_PROXIES_ENDED,
	STORAGE_KEY_HOSTED_PROXIES_GRACE_CLOSED_DAY,
	STORAGE_KEY_PRO_PURCHASE,
	STORAGE_KEY_PRO_STEP_NOT_NOW,
];

export type HostedProxiesState = {
	view: HostedProxiesView;
	// the first word about a network that just signed in is still waited for
	settling: boolean;
	// the user opened the Pro step from the small notice
	opened: boolean;
};

export type HostedProxiesWatch = {
	stop: () => void;
	/** "Not now": on to Connect. */
	skip: () => void;
	/** The small notice's Get Pro: the Pro step, whatever the connection is. */
	open: () => void;
	/** A connect was refused because the network needs Pro: a step that was skipped shows again. */
	refused: () => void;
	/** "I haven't paid": the step offers its button again. */
	notPaid: () => void;
};

const NOTHING_KNOWN: HostedProxiesState = { view: NO_HOSTED_PROXIES_VIEW, settling: false, opened: false };

function visible(): boolean {
	return document.visibilityState === "visible";
}

/**
 * Tells `onState` what to show, now and at every change, until it is stopped.
 * While it shows, in view, that the proxy came off, the toolbar badge that said
 * so goes.
 */
export function watchHostedProxies(
	onState: (state: HostedProxiesState) => void,
	readDeadlineMs: number = HOSTED_PROXIES_READ_DEADLINE_MS,
): HostedProxiesWatch {
	let stopped = false;
	let view = NO_HOSTED_PROXIES_VIEW;
	let settling = false;
	let settled = false;
	let opened = false;
	let readFailed = false;
	let skipped = false;
	let asks = 0;
	let shows = 0;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let nextAsk: ReturnType<typeof setTimeout> | undefined;
	let offerEnd: ReturnType<typeof setTimeout> | undefined;

	const markSeen = () => {
		if (view.ended && visible()) hostedProxiesEndedSeen().catch(() => {});
	};
	const show = () => {
		const turn = ++shows;
		hostedProxiesView(Date.now(), { readFailed, skipped }).then(
			(next) => {
				// a newer look at what is kept says more
				if (stopped || turn !== shows) return;
				view = next;
				if (view.step.step === "") opened = false;
				onState({ view, settling, opened });
				markSeen();
				askLater();
				showAtOfferEnd();
			},
			() => {
				// unread: nothing is said that is not known
			},
		);
	};
	// the first word came, or will not: written down, so that the network's next
	// popup does not wait for it
	const settle = () => {
		if (settled) return;
		settled = true;
		settling = false;
		signedInNetwork()
			.then((network) =>
				network?.networkId
					? chrome.storage.local.set({ [STORAGE_KEY_HOSTED_PROXIES_ASKED]: network.networkId })
					: undefined,
			)
			.catch(() => {});
	};
	const ask = () => {
		const turn = ++asks;
		clearTimeout(deadline);
		const answered = (read: boolean) => {
			if (stopped || turn !== asks) return;
			readFailed = !read;
			if (read) skipped = false;
			settle();
			show();
		};
		deadline = setTimeout(() => answered(false), readDeadlineMs);
		// an answer after the deadline still counts: it is the server's word
		chrome.runtime.sendMessage({ type: HOSTED_PROXIES_MESSAGE }).then(
			(answer: { read?: unknown } | undefined) => {
				if (turn === asks) clearTimeout(deadline);
				answered(answer?.read === true);
			},
			() => {
				if (turn === asks) clearTimeout(deadline);
				answered(false);
			},
		);
	};
	// while a purchase is waited for; one wait at a time, from the last look
	const askLater = () => {
		clearTimeout(nextAsk);
		if (0 < view.step.askAgainMillis) {
			nextAsk = setTimeout(() => {
				if (visible()) ask();
				else askLater();
			}, view.step.askAgainMillis);
		}
	};

	// the welcome offer ends while the step is open: the regular price from then
	// on. A timer later than the browser can hold fires at once, so it is not set
	const showAtOfferEnd = () => {
		clearTimeout(offerEnd);
		const left = (view.offer?.offerEndTime ?? 0) - Date.now();
		if (0 < left && left <= MAX_TIMEOUT_MS) offerEnd = setTimeout(show, left);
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
	Promise.all([signedInNetwork(), chrome.storage.local.get(STORAGE_KEY_HOSTED_PROXIES_ASKED)]).then(
		([network, stored]) => {
			const networkId = network?.networkId ?? null;
			if (stopped || settled) return;
			settling = networkId !== null && stored[STORAGE_KEY_HOSTED_PROXIES_ASKED] !== networkId;
			if (settling) show();
		},
		() => {},
	);

	return {
		stop: () => {
			stopped = true;
			clearTimeout(deadline);
			clearTimeout(nextAsk);
			clearTimeout(offerEnd);
			chrome.storage.onChanged.removeListener(onStorageChanged);
			chrome.runtime.onMessage.removeListener(onMessage);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		},
		skip: () => {
			opened = false;
			skipped = true;
			if (!view.proRequired && view.networkId !== "") skipProStep(view.networkId).catch(() => {});
			show();
		},
		open: () => {
			opened = true;
			skipped = false;
			showProStepAgain().then(show, show);
		},
		refused: () => {
			skipped = false;
			readFailed = false;
			show();
		},
		notPaid: () => {
			if (view.networkId !== "") sayNotPaid(view.networkId, Date.now()).catch(() => {});
		},
	};
}

export type HostedProxiesControls = HostedProxiesState & {
	closeGrace: () => void;
	skip: () => void;
	open: () => void;
	refused: () => void;
	/** The Pro step's button: ur.io in a tab, or its open tab again (`resume`). */
	pay: (resume: boolean) => void;
	/** "I haven't paid": the step offers its button again. */
	notPaid: () => void;
};

export function useHostedProxies(): HostedProxiesControls {
	const [state, setState] = useState<HostedProxiesState>(NOTHING_KNOWN);
	const watch = useRef<HostedProxiesWatch | null>(null);

	useEffect(() => {
		const started = watchHostedProxies(setState);
		watch.current = started;
		return () => {
			watch.current = null;
			started.stop();
		};
	}, []);

	const closeGrace = useCallback(() => {
		setState((current) => ({ ...current, view: { ...current.view, graceEndTime: null } }));
		closeGraceNotice().catch(() => {});
	}, []);
	const skip = useCallback(() => watch.current?.skip(), []);
	const open = useCallback(() => watch.current?.open(), []);
	const refused = useCallback(() => watch.current?.refused(), []);
	// the background opens the tab: a popup closes as the tab shows
	const pay = useCallback((resume: boolean) => {
		chrome.runtime.sendMessage({ type: OPEN_PRO_MESSAGE, resume }).catch(() => {});
	}, []);
	const notPaid = useCallback(() => watch.current?.notPaid(), []);

	return { ...state, closeGrace, skip, open, refused, pay, notPaid };
}
