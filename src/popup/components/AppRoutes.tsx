import React, { useEffect } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import AuthInitial from "./AuthInitial";
import { BurnerScreen } from "./BurnerScreen";
import { ConnectScreen } from "./ConnectScreen";
import { LicensesScreen } from "./LicensesScreen";
import { Screen } from "./Screen";
import { burnerPopupStart } from "@/utils/use-burner";
import { useSignIn } from "@/utils/use-sign-in";

// Signing in again, from the connect screen: back to it once signed in.
const SignInScreen: React.FC<{ tokenHeld: boolean }> = ({ tokenHeld }) => {
	const navigate = useNavigate();
	return tokenHeld ? <Navigate to="/" replace /> : <AuthInitial onBack={() => navigate("/")} />;
};

// The background signs in and out, also on its own while the popup is open (a
// renewal the server rejected), and the popup follows. Signed in without a
// token at hand, after the browser restarted, it shows the connect screen: the
// hosted proxy goes on working.
export const AppRoutes: React.FC = () => {
	const { signedIn, tokenHeld } = useSignIn();
	const navigate = useNavigate();
	useEffect(() => {
		// connecting this browser to Burner closed the popup, or opened it again
		burnerPopupStart().then(
			(atBurner) => {
				if (atBurner) navigate("/burner");
			},
			() => {},
		);
		// once, as the popup opens
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);
	if (signedIn === null) return <Screen>{null}</Screen>;
	// Burner asks the app on this computer, whose sign-in it goes by, and not this one's
	if (!signedIn) {
		return (
			<Routes>
				<Route path="/burner" element={<BurnerScreen />} />
				<Route path="*" element={<AuthInitial onBurner={() => navigate("/burner")} />} />
			</Routes>
		);
	}
	return (
		<Routes>
			<Route path="/burner" element={<BurnerScreen />} />
			<Route path="/" element={<ConnectScreen />} />
			<Route path="/licenses" element={<LicensesScreen />} />
			<Route path="/sign-in" element={<SignInScreen tokenHeld={tokenHeld} />} />
		</Routes>
	);
};
