import React, { useEffect, useRef } from "react";
import { UrButton, UrIconSpinner, UrText } from "@urnetwork/elements/react";
import {
	PRO_CANCEL_ADDRESS,
	PRO_STEP_CHECKING,
	PRO_STEP_GRACE,
	PRO_STEP_PAYING,
	PRO_STEP_UNCONFIRMED,
	proOfferTermsValues,
	type ProOffer,
	type ProStepName,
} from "@urnetwork/sdk/client";
import { getMessage, getPluralMessage, uiLanguage } from "@/utils/i18n";
import { formatEndDate } from "@/utils/data-plan-alerts";
import { fillPlaceholders } from "@/utils/out-of-balance";
import { FREE_APP_URL, watchProStepShown } from "@/utils/pro-step";
import type { HostedProxiesView } from "@/utils/hosted-proxies";
import { Screen } from "./Screen";

// The Pro step (utils/hosted-proxies.ts): one screen between a sign-in and
// Connect, and the same one for a user who is signed in. It is an offer and no
// error: what UR Pro gives comes first, and one plain line says that URnetwork is
// off in this browser where the extension took its proxy off. It sells with one
// button, "Get UR Pro" for everyone, which opens ur.io in a tab; a trial is said
// in the terms above it. There is no price, trial length or date in it that the
// server did not send, and no card field. While a purchase is waited for it has
// no such button, and from the start a link that brings it back: "I haven't paid".
//
// The welcome offer is the one every app shows, in the same words and order: the
// offer, the first year's price and what follows it, and when the offer ends as a
// date and time with no countdown. Without an offer none of it is there.

type Props = {
	view: HostedProxiesView;
	/** Opens ur.io to pay; `resume` brings its open tab back. */
	onPay: (resume: boolean) => void;
	onNotPaid: () => void;
	onNotNow: () => void;
	/** Signs out, on to the sign-in screen. */
	onSignOut: () => void;
};

// the step's heading, and the line under it
function words(step: ProStepName, view: HostedProxiesView): { title: string; body: string } {
	switch (step) {
		case PRO_STEP_PAYING:
			return { title: getMessage("extension_pro_finish_on_site"), body: "" };
		case PRO_STEP_CHECKING:
			return { title: getMessage("checking_payment"), body: getMessage("payment_confirmation_processing") };
		case PRO_STEP_UNCONFIRMED:
			return { title: getMessage("checking_payment"), body: getMessage("purchase_confirmation_timeout") };
		case PRO_STEP_GRACE:
			return {
				title: fillPlaceholders(getMessage("extension_grace"), { date: formatEndDate(view.endTime, uiLanguage()) }),
				body: getMessage("pro_benefits_with_extension"),
			};
		default:
			return { title: getMessage("extension_pro_required"), body: getMessage("pro_benefits_with_extension") };
	}
}

// digits are Western in every language, as the popup's other numbers are
const numberLocale = () => `${uiLanguage()}-u-nu-latn`;

// a text that says the welcome offer's percent
const withPercent = (key: string, offer: ProOffer) =>
	fillPlaceholders(getMessage(key), { percent: String(offer.percentOff) });

// when the welcome offer ends, in the user's time zone
const offerEnd = (offer: ProOffer) =>
	new Intl.DateTimeFormat(numberLocale(), { dateStyle: "medium", timeStyle: "short" }).format(
		new Date(offer.offerEndTime),
	);

// What it costs and when, before the button: the welcome offer, the trial, what
// comes after it, and how to cancel, in the server's numbers.
const OfferTerms: React.FC<{ offer: ProOffer | null }> = ({ offer }) => {
	const terms =
		offer && offer.termsKey !== ""
			? fillPlaceholders(
					getPluralMessage(offer.termsKey, offer.trialDays),
					proOfferTermsValues(offer, numberLocale()),
				)
			: getMessage("extension_pro_price_on_site");
	return (
		<div className="pro-step-terms" data-testid="pro-step-terms">
			{offer !== null && 0 < offer.percentOff && (
				<div className="pro-step-offer" data-testid="pro-step-offer">
					<p>{getMessage("welcome_offer_eyebrow")}</p>
					<h2>{withPercent("offer_percent_off_first_year", offer)}</h2>
				</div>
			)}
			<p className="pro-step-price">{terms}</p>
			{/* each card and each account gets one free trial */}
			{offer !== null && offer.noteKey !== "" && (
				<p className="pro-step-note" data-testid="pro-step-trial-note">
					{getMessage(offer.noteKey)}
				</p>
			)}
			{offer !== null && 0 < offer.offerEndTime && (
				<p data-testid="pro-step-offer-end">
					{fillPlaceholders(getMessage("offer_available_until"), { date: offerEnd(offer) })}
				</p>
			)}
			{offer !== null && 0 < offer.trialDays && (
				<p data-testid="pro-step-cancel">
					{fillPlaceholders(getMessage("extension_pro_trial_cancel"), { address: PRO_CANCEL_ADDRESS })}
				</p>
			)}
		</div>
	);
};

export const ProStepScreen: React.FC<Props> = ({ view, onPay, onNotPaid, onNotNow, onSignOut }) => {
	const { step, offer, ended, proRequired, networkName } = view;
	const { title, body } = words(step.step, view);
	const heading = useRef<HTMLHeadingElement>(null);
	// the step took the place of what had the focus, and says where the user is
	useEffect(() => {
		heading.current?.focus();
	}, [step.step]);
	// the welcome offer is issued once this is in the user's view
	useEffect(() => (step.sells ? watchProStepShown() : undefined), [step.sells]);

	return (
		<Screen>
			<main
				className="pro-step"
				aria-labelledby="pro-step-title"
				data-testid="pro-step"
				data-pro-step={step.step}
				data-pro-required-ended={ended ? "true" : "false"}
			>
				<div className="pro-step-body">
					<img src="/logo.png" alt="URnetwork" className="pro-step-logo" />
					<div aria-live="polite">
						<h1 id="pro-step-title" ref={heading} tabIndex={-1}>
							{title}
						</h1>
						{body !== "" && <p>{body}</p>}
						{ended && <p data-testid="pro-required-direct">{getMessage("extension_traffic_direct_now")}</p>}
					</div>

					{step.sells && (
						<>
							<OfferTerms offer={offer} />
							<UrButton fullWidth onClick={() => onPay(false)}>
								<UrText>{getMessage("become_supporter")}</UrText>
							</UrButton>
							{networkName !== "" && (
								<p className="pro-step-note">
									{fillPlaceholders(getMessage("extension_pro_opens_site"), { name: networkName })}
								</p>
							)}
						</>
					)}

					{step.step === PRO_STEP_CHECKING && (
						<div className="pro-step-spinner" aria-hidden="true">
							<UrIconSpinner />
						</div>
					)}
					{(step.step === PRO_STEP_PAYING || step.step === PRO_STEP_UNCONFIRMED) && (
						<UrButton fullWidth onClick={() => onPay(true)}>
							<UrText>{getMessage("continue_txt")}</UrText>
						</UrButton>
					)}
					{step.asksNotPaid && (
						<button type="button" className="pro-step-link" onClick={onNotPaid}>
							{getMessage("extension_payment_not_made")}
						</button>
					)}
					{step.canSkip && (
						<button type="button" className="pro-step-link" onClick={onNotNow}>
							{getMessage("not_now")}
						</button>
					)}
				</div>

				<footer className="pro-step-foot">
					{proRequired && (
						<p data-testid="pro-step-free-app">
							<a href={FREE_APP_URL} target="_blank" rel="noopener noreferrer">
								{getMessage("site_connect_free_app_title")}
							</a>{" "}
							{getMessage("site_connect_free_app_body")}
						</p>
					)}
					<div className="pro-step-account">
						{networkName !== "" && (
							<span>{fillPlaceholders(getMessage("plan_account_name"), { name: networkName })}</span>
						)}
						<button type="button" className="pro-step-link" onClick={onSignOut}>
							{getMessage("switch_account")}
						</button>
						<button type="button" className="pro-step-link" onClick={onSignOut}>
							{getMessage("sign_out")}
						</button>
					</div>
				</footer>
			</main>
		</Screen>
	);
};
