import React from "react";
import { useNavigate } from "react-router-dom";
import { UrBackButton, UrButton, UrIconSpinner, UrText } from "@urnetwork/elements/react";
import { getMessage } from "@/utils/i18n";
import { useBurner } from "@/utils/use-burner";
import { Screen } from "./Screen";

const ACTIONS: Record<string, string> = {
	pair: "browser_fill_connect_button",
	unpair: "disconnect",
	open_app: "browser_fill_open_app",
};

// Menu -> Burner: how this browser stands with Burner in the app on the same
// computer, one sentence and one button (utils/use-burner.ts).
export const BurnerScreen: React.FC = () => {
	const navigate = useNavigate();
	const { view, busy, notGranted, act } = useBurner();
	const label = view.action ? ACTIONS[view.action] : undefined;

	return (
		<Screen>
			<div className="flex-1 h-full flex flex-col" style={{ background: "var(--color-surface-0)" }}>
				<div className="px-2 pt-2">
					<UrBackButton label={getMessage("back")} onClick={() => navigate("/")} />
				</div>
				<div className="flex-1 flex flex-col items-center justify-center px-8 pb-10 text-center gap-4" data-testid="burner">
					<h1 className="text-lg font-semibold m-0">Burner</h1>
					{view.state === "" ? (
						<UrIconSpinner size={1.2} />
					) : (
						<>
							{view.code && (
								<p className="text-3xl font-semibold tracking-widest m-0" data-testid="burner-code">
									{view.code}
								</p>
							)}
							{view.state === "paired" && view.network && <p className="text-sm font-medium m-0">{view.network}</p>}
							<p className="text-sm opacity-70 m-0 max-w-[340px]" role="status">
								{getMessage(notGranted ? "browser_fill_not_granted" : view.text)}
							</p>
							{label && (
								<UrButton variant={view.action === "pair" ? "primary" : "secondary"} onClick={act} loading={busy} disabled={busy}>
									<UrText>{getMessage(label)}</UrText>
								</UrButton>
							)}
						</>
					)}
				</div>
			</div>
		</Screen>
	);
};

export default BurnerScreen;
