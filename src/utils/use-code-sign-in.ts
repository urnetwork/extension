// The popup's code entry (popup/components/AuthInitial.tsx): signs in with a
// code through the background (utils/code-sign-in.ts) and keeps how it went.
import { useCallback, useState } from "react";
import { codeSignInFailure, requestCodeSignIn, type CodeSignInFailure } from "./code-sign-in";

export function useCodeSignIn() {
	const [loading, setLoading] = useState(false);
	const [failure, setFailure] = useState<CodeSignInFailure | null>(null);

	const signIn = useCallback(async (authCode: string) => {
		setLoading(true);
		setFailure(null);
		// signed in, the popup's screens follow (utils/use-sign-in.ts)
		const answer = await requestCodeSignIn(authCode);
		if (!answer.success) setFailure(codeSignInFailure(answer.code));
		setLoading(false);
	}, []);

	return { signIn, loading, failure, setFailure };
}
