// Whether the extension is signed in, as the popup's screens follow it: the
// background signs in and out (bridge/background.ts), and storage says so.
import { useEffect, useState } from "react";
import {
	STORAGE_KEY_NETWORK_TOKEN,
	STORAGE_KEY_SIGNED_IN_NETWORK,
	readSignIn,
} from "./network-credential";

export type SignIn = {
	// null until read
	signedIn: boolean | null;
	// false when signed in without the token at hand: the browser restarted, or
	// the extension was updated, since the last sign-in
	tokenHeld: boolean;
};

export function useSignIn(): SignIn {
	const [signIn, setSignIn] = useState<SignIn>({ signedIn: null, tokenHeld: true });

	useEffect(() => {
		let cancelled = false;
		const read = () => {
			readSignIn().then(
				(next) => {
					if (!cancelled) setSignIn(next);
				},
				(err: unknown) => {
					console.error("Failed to read the sign-in:", err);
					if (!cancelled) setSignIn({ signedIn: false, tokenHeld: false });
				},
			);
		};
		const onChanged = (changes: Record<string, unknown>) => {
			if (STORAGE_KEY_SIGNED_IN_NETWORK in changes || STORAGE_KEY_NETWORK_TOKEN in changes) read();
		};
		chrome.storage.onChanged.addListener(onChanged);
		read();
		return () => {
			cancelled = true;
			chrome.storage.onChanged.removeListener(onChanged);
		};
	}, []);

	return signIn;
}
