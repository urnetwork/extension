// The background's side of the out-of-data Pro offer (utils/out-of-data-offer.ts):
// the issue call, made here so the popup loads no api call for it.
import { issueWelcomeOffer } from "../bridge/api";
import { OUT_OF_DATA_OFFER_SURFACE, TRIAL_OFFER, welcomeOfferEligible, type OutOfDataOffer } from "./out-of-data-offer";

// the call in progress: a popup that asks twice (React's StrictMode, the alert
// and a banner) shares it
let inFlight: Promise<OutOfDataOffer> | null = null;

/**
 * Issues the welcome offer if the network was never issued one, and resolves
 * what the free account is offered. Never rejects: anything that goes wrong is
 * the regular trial.
 */
export function outOfDataOffer(now: () => number = Date.now): Promise<OutOfDataOffer> {
	if (inFlight) return inFlight;
	const run = (async (): Promise<OutOfDataOffer> => {
		try {
			const { by_jwt: jwt } = await chrome.storage.local.get("by_jwt");
			if (typeof jwt !== "string" || jwt === "") return TRIAL_OFFER;
			const offer = await issueWelcomeOffer(jwt, OUT_OF_DATA_OFFER_SURFACE);
			return offer && welcomeOfferEligible(offer, now())
				? { kind: "welcome", percentOff: offer.percentOff }
				: TRIAL_OFFER;
		} catch {
			return TRIAL_OFFER;
		}
	})();
	inFlight = run;
	const done = () => {
		if (inFlight === run) inFlight = null;
	};
	run.then(done, done);
	return run;
}
