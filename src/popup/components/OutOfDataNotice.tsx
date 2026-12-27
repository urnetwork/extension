import React, { useState } from "react";
import { getMessage } from "@/utils/i18n";
import type { OutOfBalanceAlert } from "@/utils/connection-manager";
import { BUY_DATA_URL, fillPlaceholders, freeRefreshLine, outOfBalanceTitle } from "@/utils/out-of-balance";
import { GET_PRO_OUT_OF_DATA_URL } from "@/utils/get-pro-link";
import type { OutOfDataOffer } from "@/utils/out-of-data-offer";
import { useMinuteClock } from "@/utils/use-minute-clock";
import { openBuyDataAfterDisconnect } from "@/utils/use-data-plan-alerts";

// The popup's out-of-data alert (utils/out-of-balance.ts), the extension's port
// of the apps' out-of-balance block and ur.io's Connect notice: the account has
// no data left. What it sells follows the owner's rule (2026-12-15: subscribe
// first, then data packs; monetize SPEC.md D2, D3):
// - free: Pro first. It says the day's free data is used, what Pro adds, and
//   when the free data refreshes; its way forward is ur.io's Get Pro, named by
//   the offer the background found (`offer`, utils/out-of-data-offer.ts): the
//   welcome offer, issued now if the network was never issued one, else the
//   regular free trial, or Get Pro for an account that gets no trial. No data
//   packs.
// - Pro at its plan's data: Data limit reached, and Buy data (ur.io's data
//   packs; the extension is sold outside the browser stores, D1).
// While the proxy holds the traffic, ur.io cannot load through it. Pro's Buy
// data then disconnects first, saying so at the tap
// (out_of_data_buy_data_disconnect_note), and opens ur.io after
// (`disconnect`; owner, 2026-12-15, SPEC.md "D3 addendum" and P4, as the
// apps' Buy data does); the free alert says to disconnect first, with
// Disconnect the button above it. After a Disconnect the alert stays, with
// its links, until the popup closes. Where the browser has not let the extension show
// notifications, Turn on alerts sits beside the links (`turnOnAlerts`,
// popup/components/TurnOnAlerts.tsx): granted, this episode's notification
// and the next ones are posted.

// the free account's way to Pro: the offer by name once the background
// answered, Get Pro until then
function proOfferLabel(offer: OutOfDataOffer | null): string {
	if (offer?.kind === "welcome") {
		return fillPlaceholders(getMessage("offer_cta_start_trial_percent_off"), { percent: offer.percentOff });
	}
	if (offer?.kind === "trial") return getMessage("start_free_trial");
	return getMessage("get_pro");
}

export const OutOfDataNotice: React.FC<{
	alert: OutOfBalanceAlert;
	// the free account's Pro offer; null until the background answers
	offer?: OutOfDataOffer | null;
	turnOnAlerts?: React.ReactNode;
	// takes the extension's proxy off: Pro's Buy data runs it first while the
	// proxy holds the traffic
	disconnect?: () => Promise<void>;
}> = ({ alert, offer = null, turnOnAlerts, disconnect }) => {
	const now = useMinuteClock();
	const pro = alert.plan === "pro";
	const linkClass = "text-xs font-medium underline";
	// Buy data takes the proxy off before it opens ur.io
	const disconnectFirst = pro && alert.held ? disconnect : undefined;
	const buyDataDisconnects = disconnectFirst !== undefined;
	// the click is disconnecting: a second one does nothing more
	const [buying, setBuying] = useState(false);
	// Buy data was tapped while it disconnects first: the note stays said
	const [disconnectNoted, setDisconnectNoted] = useState(false);

	return (
		<div
			className="mt-2 flex flex-col gap-1"
			data-testid="out-of-data-notice"
			data-out-of-data-plan={alert.plan}
			data-out-of-data-held={alert.held ? "true" : "false"}
			data-out-of-data-offer={pro ? undefined : (offer?.kind ?? "unread")}
		>
			<span className="text-xs font-semibold" role="alert" style={{ color: "var(--ur-color-yellow-light)" }}>
				{outOfBalanceTitle(getMessage, pro)}
			</span>
			<span className="text-xs">{getMessage(pro ? "out_of_data_pro_body" : "out_of_data_free_body")}</span>
			{!pro && <span className="text-xs opacity-80">{freeRefreshLine(getMessage, now)}</span>}
			{alert.held && <span className="text-xs opacity-80">{getMessage("extension_out_of_data_held")}</span>}
			{alert.held && !buyDataDisconnects && (
				<span className="text-xs opacity-80">
					{getMessage(pro ? "extension_data_limit_disconnect_first" : "insufficient_balance_disconnect_first")}
				</span>
			)}
			{!pro && offer?.kind === "welcome" && (
				<span className="mt-1 text-[10px] font-semibold uppercase tracking-wide opacity-70">
					{getMessage("welcome_offer_eyebrow")}
				</span>
			)}
			<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
				{pro ? (
					<a
						className={linkClass}
						href={BUY_DATA_URL}
						target="_blank"
						rel="noopener noreferrer"
						data-disconnects-first={buyDataDisconnects ? "true" : undefined}
						aria-busy={buying ? true : undefined}
						onClick={
							disconnectFirst
								? (event) => {
										event.preventDefault();
										if (buying) return;
										setBuying(true);
										void openBuyDataAfterDisconnect(disconnectFirst, undefined, undefined, () =>
											setDisconnectNoted(true),
										).finally(() => setBuying(false));
									}
								: undefined
						}
					>
						{getMessage("extension_buy_data")}
					</a>
				) : (
					<a className={linkClass} href={GET_PRO_OUT_OF_DATA_URL} target="_blank" rel="noopener noreferrer">
						{proOfferLabel(offer)}
					</a>
				)}
				{turnOnAlerts}
			</div>
			{disconnectNoted && (
				<span className="text-xs opacity-80" role="status" data-testid="buy-data-disconnect-note">
					{getMessage("out_of_data_buy_data_disconnect_note")}
				</span>
			)}
		</div>
	);
};

export default OutOfDataNotice;
