// The Pro offer of a free account that ran out of data (owner, 2026-12-15;
// monetize SPEC.md D2): Pro first, with the welcome offer.
// - A network that was never issued the welcome offer is issued it now, from
//   the surface out_of_data (POST /onboarding/offer/issue), and shown it.
// - A network with an active offer is shown it.
// - Otherwise (expired, redeemed, refused, the in-app holdout, an older server
//   that answers "Unknown surface.", or no answer) the regular 14-day trial at
//   the regular price.
// - A network that gets no free trial (owner, 2026-12-22: one per account), or
//   whose trial the server did not say, is promised none, with or without the
//   welcome offer: Get Pro, and ur.io's sheet says what is charged.
// The issue call is idempotent and issues once per network: for a network
// that has an offer it answers that offer, whatever its state, so one call
// tells all three cases apart (bridge/api.ts issueWelcomeOffer).
//
// The popup asks for it when its out-of-data alert shows for a free account,
// and when the user takes the low-data banner's Get Pro (utils/
// data-plan-alerts.ts): the background runs it (OUT_OF_DATA_OFFER,
// background/index.ts; utils/out-of-data-offer-issue.ts), so a popup that
// closes as ur.io opens loses nothing. This module is what the two share.
// Both open ur.io's Get Pro (GET_PRO_URL, marked out_of_data so ur.io's
// paywall.shown names the entry point: utils/get-pro-link.ts), which shows the
// welcome offer while the network has an active one and the regular sheet with
// its trial otherwise; it never issues an offer itself.
//
// The extension sends no client events (no other code of it does), so the
// SPEC's upsell.out_of_data.* events are not sent from here.
import type { WelcomeOfferReading } from "../bridge/api";

export const OUT_OF_DATA_OFFER_SURFACE = "out_of_data";

export const OUT_OF_DATA_OFFER_MESSAGE = "OUT_OF_DATA_OFFER";

// welcome: the welcome offer, a free trial with percentOff off the first year;
// trial: the regular 14-day trial; pro: Pro, with no word of a trial
export type OutOfDataOffer = { kind: "welcome"; percentOff: number } | { kind: "trial" } | { kind: "pro" };

export const PLAIN_PRO_OFFER: OutOfDataOffer = { kind: "pro" };

/** Whether an offer as the server answered it can be redeemed at `now`. */
export function welcomeOfferEligible(offer: WelcomeOfferReading | null, now: number): boolean {
	return offer !== null && offer.state === "active" && now < offer.expiresAt && 0 < offer.percentOff;
}

/** The offer as the background answered it, or plain Pro when the answer is not one. */
export function parseOutOfDataOffer(value: unknown): OutOfDataOffer {
	const offer = (value ?? {}) as { kind?: unknown; percentOff?: unknown };
	if (offer.kind === "welcome" && typeof offer.percentOff === "number" && 0 < offer.percentOff) {
		return { kind: "welcome", percentOff: offer.percentOff };
	}
	return offer.kind === "trial" ? { kind: "trial" } : PLAIN_PRO_OFFER;
}
