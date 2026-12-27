// A free account that ran out of data is offered Pro first, with the welcome
// offer (owner, 2026-12-15; monetize SPEC.md D2; utils/out-of-data-offer.ts):
// - never issued one: it is issued now, from the surface out_of_data, and shown;
// - an active one: shown;
// - otherwise (expired, redeemed, refused, an older server's "Unknown
//   surface.", no answer): the regular 14-day trial;
// - a network that gets no free trial, or whose trial the server did not say:
//   Get Pro, with no word of a trial.
// The background makes the call (OUT_OF_DATA_OFFER), with the network's jwt.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, POPUP_SENDER, type ChromeMock } from "./chrome-mock";
import { makeJwt, NETWORK_ID } from "./bridge/harness";

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });
const NOW = Date.parse("2026-12-15T18:47:30Z");
const DAY = 24 * 60 * 60 * 1000;

const offer = (state: string, expiresAt = NOW + 5 * DAY) => ({ state, percentOff: 25, expiresAt });

describe("the out-of-data Pro offer", () => {
	let mock: ChromeMock;
	let issue: typeof import("../src/utils/out-of-data-offer-issue");
	let shared: typeof import("../src/utils/out-of-data-offer");
	const issueWelcomeOffer = vi.fn();
	// what the network's year of Pro costs and starts with (bridge/api.ts)
	const proOffer = vi.fn();

	beforeEach(async () => {
		vi.resetModules();
		mock = installChromeMock();
		mock.seedStorage({ by_jwt: JWT });
		issueWelcomeOffer.mockReset();
		proOffer.mockReset().mockResolvedValue({ trialDays: 14 });
		vi.doMock("../src/bridge/api", () => ({
			issueWelcomeOffer: (...args: unknown[]) => issueWelcomeOffer(...args),
			proOffer: (...args: unknown[]) => proOffer(...args),
		}));
		issue = await import("../src/utils/out-of-data-offer-issue");
		shared = await import("../src/utils/out-of-data-offer");
	});

	it("never issued: issued now from out_of_data, and the welcome offer is shown", async () => {
		issueWelcomeOffer.mockResolvedValue(offer("active"));

		expect(await issue.outOfDataOffer(() => NOW)).toEqual({ kind: "welcome", percentOff: 25 });
		expect(issueWelcomeOffer).toHaveBeenCalledTimes(1);
		expect(issueWelcomeOffer).toHaveBeenCalledWith(JWT, "out_of_data");
	});

	it("an offer that expired, was redeemed, or ran out by the client's clock: the regular trial", async () => {
		for (const answer of [offer("expired"), offer("redeemed"), offer("active", NOW - 1)]) {
			issueWelcomeOffer.mockResolvedValue(answer);
			expect(await issue.outOfDataOffer(() => NOW)).toEqual({ kind: "trial" });
		}
	});

	it("refused (the holdout, an older server's unknown surface) or no answer: the regular trial", async () => {
		issueWelcomeOffer.mockResolvedValue(null);
		expect(await issue.outOfDataOffer(() => NOW)).toEqual({ kind: "trial" });

		issueWelcomeOffer.mockRejectedValue(new Error("offline"));
		expect(await issue.outOfDataOffer(() => NOW)).toEqual({ kind: "trial" });
	});

	// one free trial per account: the button follows the server's answer
	it("no free trial, or none the server said: Get Pro, with or without the welcome offer", async () => {
		for (const answer of [offer("active"), offer("expired"), null]) {
			issueWelcomeOffer.mockResolvedValue(answer);
			for (const year of [{ trialDays: 0 }, null]) {
				proOffer.mockResolvedValue(year);
				expect(await issue.outOfDataOffer(() => NOW)).toEqual({ kind: "pro" });
			}
			proOffer.mockRejectedValue(new Error("offline"));
			expect(await issue.outOfDataOffer(() => NOW)).toEqual({ kind: "pro" });
		}
		// the offer is issued all the same: ur.io's sheet shows it
		expect(issueWelcomeOffer).toHaveBeenCalledWith(JWT, "out_of_data");
	});

	it("signed out: Get Pro, and no call", async () => {
		mock.storageData.delete("by_jwt");

		expect(await issue.outOfDataOffer(() => NOW)).toEqual({ kind: "pro" });
		expect(issueWelcomeOffer).not.toHaveBeenCalled();
		expect(proOffer).not.toHaveBeenCalled();
	});

	it("asked twice at once: one call", async () => {
		let answer: (value: unknown) => void = () => {};
		issueWelcomeOffer.mockReturnValue(new Promise((resolve) => (answer = resolve)));

		const first = issue.outOfDataOffer(() => NOW);
		const second = issue.outOfDataOffer(() => NOW);
		answer(offer("active"));

		expect(await first).toEqual({ kind: "welcome", percentOff: 25 });
		expect(await second).toEqual({ kind: "welcome", percentOff: 25 });
		expect(issueWelcomeOffer).toHaveBeenCalledTimes(1);
	});

	it("the popup reads the background's answer, and anything else as Get Pro", () => {
		expect(shared.parseOutOfDataOffer({ kind: "welcome", percentOff: 25 })).toEqual({ kind: "welcome", percentOff: 25 });
		expect(shared.parseOutOfDataOffer({ kind: "welcome", percentOff: 0 })).toEqual({ kind: "pro" });
		expect(shared.parseOutOfDataOffer({ kind: "trial" })).toEqual({ kind: "trial" });
		expect(shared.parseOutOfDataOffer({ kind: "pro" })).toEqual({ kind: "pro" });
		expect(shared.parseOutOfDataOffer(undefined)).toEqual({ kind: "pro" });
	});
});

// the background answers the popup's OUT_OF_DATA_OFFER, so a popup that closes
// as ur.io opens loses nothing
describe("the background's OUT_OF_DATA_OFFER", () => {
	it("answers with the offer", async () => {
		vi.resetModules();
		const mock = installChromeMock();
		mock.seedStorage({ by_jwt: JWT });
		const issueWelcomeOffer = vi.fn(async () => offer("active", Date.now() + DAY));
		vi.doMock("../src/bridge/api", () => ({
			authNetworkClient: vi.fn(),
			removeNetworkClient: vi.fn(async () => true),
			activeProxyClientIds: vi.fn(async () => null),
			subscriptionBalance: vi.fn(async () => null),
			subscriptionWindows: vi.fn(async () => null),
			issueWelcomeOffer,
			proOffer: vi.fn(async () => ({ trialDays: 14 })),
		}));
		// the background's start (restore after 2 s) never runs here
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		try {
			await import("../src/background/index");
			// its alarms: the health check's and the data and plan alerts'
			expect([...mock.alarms.keys()]).toEqual(expect.arrayContaining(["node-health-check", "data-plan-alerts"]));

			const answer = await new Promise((resolve) => {
				const handled = mock.onMessageResponders.some(
					(responder) => responder({ type: "OUT_OF_DATA_OFFER" }, POPUP_SENDER, resolve) === true,
				);
				expect(handled).toBe(true);
			});

			expect(answer).toEqual({ kind: "welcome", percentOff: 25 });
			expect(issueWelcomeOffer).toHaveBeenCalledWith(JWT, "out_of_data");
		} finally {
			vi.useRealTimers();
			vi.doUnmock("../src/bridge/api");
		}
	});
});

// The low-data banner's Get Pro (popup/components/DataPlanBanners.tsx) waits
// for the offer to be issued, at most 4 s (every app's one offer wait, SPEC.md
// P2), before it opens ur.io, so the first visit shows an offer issued now
// (coordinator, 2026-12-15).
describe("the low-data banner's Get Pro", () => {
	let mock: ChromeMock;
	let hooks: typeof import("../src/utils/use-data-plan-alerts");

	beforeEach(async () => {
		vi.resetModules();
		mock = installChromeMock();
		hooks = await import("../src/utils/use-data-plan-alerts");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// the background's answer, when the test gives it
	function background(): { sent: unknown[]; answer: (value: unknown) => void } {
		const sent: unknown[] = [];
		let answer: (value: unknown) => void = () => {};
		Object.assign(mock.chrome.runtime, {
			sendMessage: vi.fn((message: unknown) => {
				sent.push(message);
				return new Promise((resolve) => (answer = resolve));
			}),
		});
		return { sent, answer: (value) => answer(value) };
	}

	it("opens ur.io's Get Pro once the offer is issued, not before", async () => {
		const bg = background();
		const open = vi.fn();

		const done = hooks.openProOfferAfterIssue(undefined, open);
		expect(bg.sent).toEqual([{ type: "OUT_OF_DATA_OFFER" }]);
		await vi.advanceTimersByTimeAsync(300);
		expect(open).not.toHaveBeenCalled();

		bg.answer({ kind: "welcome", percentOff: 25 });
		await done;
		expect(open).toHaveBeenCalledTimes(1);
		expect(open).toHaveBeenCalledWith("https://ur.io/app/offer?entry=out_of_data");
	});

	it("opens it regardless after 4 s when the background has not answered", async () => {
		background();
		const open = vi.fn();

		const done = hooks.openProOfferAfterIssue(undefined, open);
		await vi.advanceTimersByTimeAsync(3_999);
		expect(open).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await done;
		expect(open).toHaveBeenCalledWith("https://ur.io/app/offer?entry=out_of_data");
	});

	it("opens it at once when the background cannot be asked", async () => {
		Object.assign(mock.chrome.runtime, { sendMessage: vi.fn(async () => Promise.reject(new Error("no receiver"))) });
		const open = vi.fn();

		await hooks.openProOfferAfterIssue(undefined, open);
		expect(open).toHaveBeenCalledWith("https://ur.io/app/offer?entry=out_of_data");
	});

	it("the one offer wait: 4 s, the out-of-data alert's too, inside a click's 5 s of user activation", () => {
		expect(hooks.OFFER_ISSUE_CAP_MS).toBe(4_000);
		expect(hooks.OFFER_ISSUE_CAP_MS).toBe(hooks.OFFER_WAIT_MS);
		expect(hooks.OFFER_ISSUE_CAP_MS).toBeLessThan(5_000);
	});
});

// Pro's Buy data while the extension's proxy holds the traffic at the data
// limit (popup/components/OutOfDataNotice.tsx; owner, 2026-12-15, SPEC.md "D3
// addendum"): ur.io cannot load through the held proxy, so it disconnects
// first, then opens ur.io's data packs.
describe("Pro's Buy data while the proxy holds the traffic", () => {
	let hooks: typeof import("../src/utils/use-data-plan-alerts");

	beforeEach(async () => {
		vi.resetModules();
		installChromeMock();
		hooks = await import("../src/utils/use-data-plan-alerts");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("disconnects, and opens ur.io's Buy data only once the proxy is off", async () => {
		const order: string[] = [];
		let disconnected: () => void = () => {};
		const disconnect = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					order.push("disconnect");
					disconnected = () => {
						order.push("disconnected");
						resolve();
					};
				}),
		);
		const open = vi.fn((url: string) => order.push(`open ${url}`));
		// out_of_data_buy_data_disconnect_note, said at the tap (SPEC.md P4)
		const noted = vi.fn(() => order.push("noted"));

		const done = hooks.openBuyDataAfterDisconnect(disconnect, 3_000, open, noted);
		expect(disconnect).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(500);
		expect(open).not.toHaveBeenCalled();

		disconnected();
		await done;
		expect(order).toEqual(["noted", "disconnect", "disconnected", "open https://ur.io/buy-data"]);
	});

	it("opens it regardless after 3 s when the disconnect has not ended", async () => {
		const open = vi.fn();

		const done = hooks.openBuyDataAfterDisconnect(() => new Promise<void>(() => {}), 3_000, open);
		await vi.advanceTimersByTimeAsync(2_999);
		expect(open).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await done;
		expect(open).toHaveBeenCalledWith("https://ur.io/buy-data");
	});

	it("opens it when the disconnect fails", async () => {
		const open = vi.fn();

		await hooks.openBuyDataAfterDisconnect(async () => Promise.reject(new Error("no answer")), 3_000, open);
		expect(open).toHaveBeenCalledWith("https://ur.io/buy-data");

		await hooks.openBuyDataAfterDisconnect(
			() => {
				throw new Error("no manager");
			},
			3_000,
			open,
		);
		expect(open).toHaveBeenCalledTimes(2);
	});

	it("the default wait stays inside a click's 5 s of user activation", () => {
		expect(hooks.DISCONNECT_CAP_MS).toBeLessThan(5_000);
	});
});
