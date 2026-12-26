import { useEffect, useState } from "react";
import {
	GET_WEBRTC_PROTECTION,
	WEBRTC_PROTECTION_CHANGED,
	parseWebRtcProtection,
	type WebRtcProtection,
} from "./privacy-settings";

// What WebRTC is held to while the extension's proxy is set
// (utils/privacy-settings.ts), as the background reads it: asked each time
// `connected` turns true, and followed while the popup is open (Chromium tells
// an open popup when another extension takes the setting or gives it back).
// null while not connected, and until the background answers.
export function useWebRtcProtection(connected: boolean): WebRtcProtection | null {
	const [protection, setProtection] = useState<WebRtcProtection | null>(null);

	useEffect(() => {
		if (!connected) return;
		let cancelled = false;
		// a change while the question is out is newer than its answer
		let changed = false;
		chrome.runtime
			.sendMessage({ type: GET_WEBRTC_PROTECTION })
			.then((answer: unknown) => {
				if (cancelled || changed) return;
				setProtection(parseWebRtcProtection((answer as { protection?: unknown } | undefined)?.protection));
			})
			.catch(() => {
				// unread: the popup says nothing it does not know
			});
		const onMessage = (message: unknown) => {
			const { type, protection } = (message ?? {}) as { type?: unknown; protection?: unknown };
			if (type !== WEBRTC_PROTECTION_CHANGED || cancelled) return;
			changed = true;
			setProtection(parseWebRtcProtection(protection));
		};
		chrome.runtime.onMessage?.addListener(onMessage);
		return () => {
			cancelled = true;
			chrome.runtime.onMessage?.removeListener(onMessage);
		};
	}, [connected]);

	return connected ? protection : null;
}
