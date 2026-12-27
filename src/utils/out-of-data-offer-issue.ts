// The background's side of the out-of-data Pro offer (utils/out-of-data-offer.ts):
// the issue call, and the read of the network's free trial, made here so the popup
// loads no api call for them.
import { issueWelcomeOffer, proOffer } from "../bridge/api";
import { OUT_OF_DATA_OFFER_SURFACE, PLAIN_PRO_OFFER, welcomeOfferEligible, type OutOfDataOffer } from "./out-of-data-offer";

// the call in progress: a popup that asks twice (React's StrictMode, the alert
// and a banner) shares it
let inFlight: Promise<OutOfDataOffer> | null = null;

/**
 * Issues the welcome offer if the network was never issued one, and resolves
 * what the free account is offered. Never rejects: a trial the server did not
 * say the network gets is not promised.
 */
export function outOfDataOffer(now: () => number = Date.now): Promise<OutOfDataOffer> {
	if (inFlight) return inFlight;
	const run = (async (): Promise<OutOfDataOffer> => {
		try {
			const { by_jwt: jwt } = await chrome.storage.local.get("by_jwt");
			if (typeof jwt !== "string" || jwt === "") return PLAIN_PRO_OFFER;
			const [welcome, year] = await Promise.all([
				issueWelcomeOffer(jwt, OUT_OF_DATA_OFFER_SURFACE).catch(() => null),
				proOffer(jwt, now()),
			]);
			if (!year || !(0 < year.trialDays)) return PLAIN_PRO_OFFER;
			return welcome && welcomeOfferEligible(welcome, now())
				? { kind: "welcome", percentOff: welcome.percentOff }
				: { kind: "trial" };
		} catch {
			return PLAIN_PRO_OFFER;
		}
	})();
	inFlight = run;
	const done = () => {
		if (inFlight === run) inFlight = null;
	};
	run.then(done, done);
	return run;
}
