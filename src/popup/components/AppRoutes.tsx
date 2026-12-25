import React from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import AuthInitial from "./AuthInitial";
import { ConnectScreen } from "./ConnectScreen";
import { LicensesScreen } from "./LicensesScreen";
import { Screen } from "./Screen";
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
	if (signedIn === null) return <Screen>{null}</Screen>;
	if (!signedIn) return <AuthInitial />;
	return (
		<Routes>
			<Route path="/" element={<ConnectScreen />} />
			<Route path="/licenses" element={<LicensesScreen />} />
			<Route path="/sign-in" element={<SignInScreen tokenHeld={tokenHeld} />} />
		</Routes>
	);
};
