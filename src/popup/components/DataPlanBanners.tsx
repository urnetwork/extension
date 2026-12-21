import React, { useState } from "react";
import { getMessage, uiLanguage } from "@/utils/i18n";
import { GET_PRO_OUT_OF_DATA_URL, GET_PRO_RENEW_URL } from "@/utils/get-pro-link";
import {
	closeDataPlanBanner,
	lowDataBody,
	proEndingRenewUrl,
	proEndingTitle,
	type DataPlanBanner,
	type LowDataAlert,
	type ProEndingAlert,
} from "@/utils/data-plan-alerts";
import { openProOfferAfterIssue } from "@/utils/use-data-plan-alerts";
import { useMinuteClock } from "@/utils/use-minute-clock";

// The popup's data and plan banners (utils/data-plan-alerts.ts; owner
// 2026-12-15, monetize SPEC.md D4), shown whatever the "Data and plan alerts"
// switch says (it stops their notifications only), in the style of the
// out-of-data alert (OutOfDataNotice.tsx). Each has a close that lasts the
// rest of the UTC day, across restarts (SPEC.md P10): the background leaves a
// banner closed today out of its answer (withoutClosedBanners).

const linkClass = "text-xs font-medium underline";
const titleStyle = { color: "var(--ur-color-yellow-light)" };

// a banner's title, with its close
const BannerTitle: React.FC<{ title: string; banner: DataPlanBanner; onClose: () => void }> = ({
	title,
	banner,
	onClose,
}) => (
	<div className="flex items-start justify-between gap-2">
		<span className="text-xs font-semibold" role="status" style={titleStyle}>
			{title}
		</span>
		<button
			type="button"
			className="text-xs leading-none opacity-70 hover:opacity-100"
			aria-label={getMessage("close")}
			title={getMessage("close")}
			data-close-banner={banner}
			onClick={() => {
				onClose();
				void closeDataPlanBanner(banner).catch(() => {});
			}}
		>
			<span aria-hidden="true">×</span>
		</button>
	</div>
);

// Low data (a free account): most of the day's free data is used. Its Get Pro
// opens the same Pro offer as running out does: the background issues the
// welcome offer first if the network was never issued one, and the click
// waits for that (at most OFFER_ISSUE_CAP_MS) before it opens ur.io, so the
// first visit shows the offer.
export const LowDataBanner: React.FC<{ alert: LowDataAlert }> = ({ alert }) => {
	const now = useMinuteClock();
	// the click is waiting for the offer: a second one opens nothing more
	const [opening, setOpening] = useState(false);
	const [closed, setClosed] = useState(false);
	if (closed) return null;
	return (
		<div className="mt-2 flex flex-col gap-1" data-testid="data-low-banner">
			<BannerTitle title={getMessage("data_low_title")} banner="lowData" onClose={() => setClosed(true)} />
			<span className="text-xs">{lowDataBody(getMessage, alert, now, uiLanguage())}</span>
			<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
				<a
					className={linkClass}
					href={GET_PRO_OUT_OF_DATA_URL}
					target="_blank"
					rel="noopener noreferrer"
					aria-busy={opening ? true : undefined}
					onClick={(event) => {
						event.preventDefault();
						if (opening) return;
						setOpening(true);
						void openProOfferAfterIssue().finally(() => setOpening(false));
					}}
				>
					{getMessage("get_pro")}
				</a>
			</div>
		</div>
	);
};

// Pro ending (a year of Pro that will not renew by itself), from 14 days
// before its end, and for a crypto year not before its paid term ends. Renew
// (SPEC.md P9): a Stripe, App Store or Google Play subscription with
// auto-renew off is resumed on ur.io's Manage subscription, so a second
// subscription is never sold beside it; a gift, manual, crypto or gamma year
// renews through ur.io's Get Pro.
export const ProEndingBanner: React.FC<{ alert: ProEndingAlert }> = ({ alert }) => {
	const [closed, setClosed] = useState(false);
	if (closed) return null;
	return (
		<div className="mt-2 flex flex-col gap-1" data-testid="pro-ending-banner">
			<BannerTitle
				title={proEndingTitle(getMessage, alert, uiLanguage())}
				banner="proEnding"
				onClose={() => setClosed(true)}
			/>
			<span className="text-xs">{getMessage("pro_ending_body")}</span>
			<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
				<a className={linkClass} href={proEndingRenewUrl(alert, GET_PRO_RENEW_URL)} target="_blank" rel="noopener noreferrer">
					{getMessage("crypto_term_renew")}
				</a>
			</div>
		</div>
	);
};
