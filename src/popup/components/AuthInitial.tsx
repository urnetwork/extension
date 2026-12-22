import React, { useEffect, useState } from "react";
import { UrButton, UrInput, UrText } from "@urnetwork/elements/react";
import { getMessage } from "@/utils/i18n";
import { useAuth } from "@urnetwork/sdk/react";
import { codeSignInFailure, codeSignInFailureText } from "@/utils/code-sign-in";
import { useCodeSignIn } from "@/utils/use-code-sign-in";

interface JWTReceivedMessage {
	type: "JWT_RECEIVED";
	jwt: string;
	networkName?: string;
}

// The popup signed out. A code, typed or from SSO, signs the extension in
// with a session of its own (utils/code-sign-in.ts).
const AuthInitial: React.FC = () => {
	const [authCode, setAuthCode] = useState("");
	const [ssoLoading, setSsoLoading] = useState(false);
	const { setAuth } = useAuth();
	const { signIn, loading, failure, setFailure } = useCodeSignIn();
	const failureText = codeSignInFailureText(failure);

	useEffect(() => {
		const messageListener = (message: JWTReceivedMessage) => {
			if (message.type === "JWT_RECEIVED" && message.jwt) {
				setAuth(message.jwt, message.networkName);
			}
		};
		chrome.runtime.onMessage.addListener(messageListener);
		return () => chrome.runtime.onMessage.removeListener(messageListener);
	}, [setAuth]);

	const handleLogin = async (e?: React.FormEvent) => {
		if (e) e.preventDefault();
		if (!authCode.trim()) return;
		await signIn(authCode.trim());
	};

	const handleSsoLogin = async () => {
		setSsoLoading(true);
		setFailure(null);
		try {
			const response = await chrome.runtime.sendMessage({ type: "START_SSO" });
			if (!response?.success) {
				console.error("SSO failed:", response?.error);
				// the session cap's refusal says what to do; a closed or failed
				// SSO window says nothing, as before
				if (codeSignInFailure(response?.code) === "session_limit_reached") {
					setFailure("session_limit_reached");
				}
			}
		} catch (err) {
			console.error("Failed to initiate SSO:", err);
		} finally {
			setSsoLoading(false);
		}
	};

	const renderInstructionsWithLink = (text: string): React.ReactNode => {
		const parts = text.split(/(\{link\}|\{\/link\})/);
		const nodes: React.ReactNode[] = [];
		let inLink = false;
		let linkBuffer: string[] = [];

		parts.forEach((part, i) => {
			if (part === "{link}") {
				inLink = true;
				linkBuffer = [];
			} else if (part === "{/link}") {
				inLink = false;
				nodes.push(
					<a
						key={i}
						href="https://ur.io"
						target="_blank"
						rel="noopener noreferrer"
						className="text-ur-blue-electric hover:underline"
					>
						{linkBuffer.join("")}
					</a>,
				);
				linkBuffer = [];
			} else if (inLink) {
				linkBuffer.push(part);
			} else {
				nodes.push(part);
			}
		});

		return <>{nodes}</>;
	};

	return (
		<div className="h-full w-full flex items-center justify-center" style={{ background: "var(--color-surface-0)" }}>
			<div className="w-full max-w-[300px] text-center">
				{/* Logo */}
				<div className="flex justify-center mb-6">
					<img src="/logo.png" alt="URnetwork" className="h-12 w-12 rounded-xl" />
				</div>

				<h1 className="text-lg font-semibold mb-1">
					{getMessage("stay_completely_private_and_anonymous")}
				</h1>
				<p className="text-sm opacity-50 mb-6">{getMessage("with_urnetwork")}</p>

				{/* SSO Login button */}
				<UrButton
					onClick={handleSsoLogin}
					loading={ssoLoading}
					disabled={ssoLoading}
					fullWidth
					className="mb-4"
				>
					Login with SSO
				</UrButton>

				{/* Divider */}
				<div className="flex items-center gap-3 mb-4">
					<div className="flex-1 h-px opacity-15" style={{ background: "white" }} />
					<span className="text-xs opacity-40">{getMessage("or")}</span>
					<div className="flex-1 h-px opacity-15" style={{ background: "white" }} />
				</div>

				{/* Manual auth code form */}
				<form onSubmit={handleLogin} className="text-left">
					<label className="block text-sm font-medium opacity-70 mb-1.5">
						{getMessage("auth_code_input_label")}
					</label>
					<div className="mb-4 rounded-xl overflow-hidden" style={{ background: "var(--color-surface-2)" }}>
						<UrInput
							placeholder={getMessage("auth_code_input_placeholder")}
							value={authCode}
							onInput={(e) => setAuthCode(e.detail.value)}
							invalid={failure === "refused"}
							hint={failure === "refused" ? getMessage("auth_code_input_invalid") : undefined}
							type="password"
						/>
					</div>

					<UrButton
						buttonType="submit"
						onClick={() => handleLogin()}
						loading={loading}
						disabled={loading || !authCode.trim()}
						fullWidth
						variant="secondary"
						className="mb-4"
					>
						{getMessage("launch")}
					</UrButton>
				</form>

				<p className="text-xs opacity-60 leading-relaxed">
					{renderInstructionsWithLink(getMessage("access_auth_code_instructions"))}
				</p>

				{failureText && (
					<div className="mt-3">
						<UrText variant="small" className="text-ur-coral">
							{failureText}
						</UrText>
					</div>
				)}
			</div>
		</div>
	);
};

export default AuthInitial;
