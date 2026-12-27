import { useCallback, useEffect, useRef, useState } from "react";
import { burnerAccessGranted, requestBurnerAccess } from "../burner/access";
import type { BurnerView } from "../burner/messages";
import { burnerConnecting, burnerOpenApp, burnerPair, burnerState, burnerUnpair, setBurnerConnecting } from "../burner/session";

// The popup's view of Burner. The app on this computer decides what it says and what
// its button does (burner/session.ts); the popup reads it again while it is open,
// since the person answers in the app.
const READ_MILLIS = 1_500;

const UNREAD: BurnerView = { state: "", text: "" };
const FAILED: BurnerView = { state: "not_ready", text: "browser_fill_failed", action: "" };

/** The popup's address while it opens again at its Burner page. */
const BURNER_HASH = "#burner";

/** Where the popup starts: at Burner while a connecting waits there. */
export async function burnerPopupStart(): Promise<boolean> {
	return location.hash === BURNER_HASH || (await burnerConnecting()) !== null;
}

/**
 * Chromium gives connectNative only to a context that opens after the person allowed it.
 * The popup is one of a moment, so it opens again.
 */
function reopenWhereStale(): boolean {
	if (typeof chrome.runtime.connectNative === "function" || location.hash === BURNER_HASH) return false;
	location.hash = BURNER_HASH;
	location.reload();
	return true;
}

export function useBurner(): { view: BurnerView; busy: boolean; notGranted: boolean; act: () => void } {
	const [view, setView] = useState<BurnerView>(UNREAD);
	const [busy, setBusy] = useState(false);
	const [notGranted, setNotGranted] = useState(false);
	// read before any click: nothing may be awaited between the click and the request
	const granted = useRef(false);

	useEffect(() => {
		let ended = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			granted.current = await burnerAccessGranted();
			const next = await burnerState().catch(() => FAILED);
			if (ended) return;
			setView(next);
			timer = setTimeout(read, READ_MILLIS);
		};
		void read();
		return () => {
			ended = true;
			clearTimeout(timer);
		};
	}, []);

	const act = useCallback(() => {
		if (busy) return;
		const run = (work: Promise<BurnerView | null>) => {
			setBusy(true);
			void work
				.catch(() => FAILED)
				.then((next) => {
					if (next) setView(next);
					setBusy(false);
				});
		};
		const connect = async (asked: Promise<boolean>): Promise<BurnerView | null> => {
			const allowed = await asked;
			setNotGranted(!allowed);
			if (!allowed) {
				await setBurnerConnecting(null);
				return null;
			}
			return reopenWhereStale() ? null : burnerPair();
		};
		switch (view.action) {
			case "pair": {
				setNotGranted(false);
				// not awaited: the request goes out inside the click. The background goes on from
				// here where the browser's question closes the popup
				if (!granted.current) void setBurnerConnecting("asked");
				run(connect(granted.current ? Promise.resolve(true) : requestBurnerAccess()));
				return;
			}
			case "unpair":
				run(burnerUnpair());
				return;
			case "open_app":
				run(burnerOpenApp().then(() => null));
				return;
		}
	}, [busy, view.action]);

	return { view, busy, notGranted, act };
}
