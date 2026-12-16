// Data and plan alerts (owner, 2026-12-15; monetize SPEC.md D4,
// utils/data-plan-alerts.ts and utils/data-plan-alerts-check.ts):
// - low data, free accounts only: no more than 20% of the day's starting
//   balance left, and not out of data yet;
// - Pro ending, a year of Pro that will not renew by itself only, from 14
//   days before its end, and for a crypto year never before its paid term
//   ends.
// Each may post one browser notification (low data at most once a UTC day,
// Pro ending once per end date, for a gift, manual, store or gamma window
// only), only where the browser already lets the extension post one, and only
// while the "Data and plan alerts" switch is on (its default). Nothing here
// asks for the permission. The popup's banners show whatever the switch says,
// and each closes for the rest of the UTC day. The parity decisions are
// SPEC.md P2-P18 (coordinator, 2026-12-15).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, message, type ChromeMock } from "./chrome-mock";
import { makeJwt, NETWORK_ID, OTHER_NETWORK_ID } from "./bridge/harness";
import type { SubscriptionWindow } from "../src/bridge/api";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const JWT = makeJwt({ network_id: NETWORK_ID, network_name: "testnet", user_id: "user-1" });

// 2026-12-15 18:47:30 UTC: the free refresh is 5 h 13 min away
const NOW = Date.parse("2026-12-15T18:47:30Z");

// a free day of 2 GiB with `left` bytes left
const free = (left: number) => ({ balanceByteCount: left, pro: false, startBalanceByteCount: 2 * GIB });
const PRO = { balanceByteCount: 900 * GIB, pro: true, startBalanceByteCount: 1000 * GIB };

const storeWindow = (
	store: string,
	end: number,
	autoRenew: boolean | null,
	cancelAtPeriodEnd = false,
	more: Partial<SubscriptionWindow> = {},
): SubscriptionWindow => ({
	store,
	endTime: end,
	autoRenew,
	cancelAtPeriodEnd,
	cadence: "yearly",
	trial: false,
	...more,
});

describe("the decisions", () => {
	let alerts: typeof import("../src/utils/data-plan-alerts");

	beforeEach(async () => {
		installChromeMock();
		alerts = await import("../src/utils/data-plan-alerts");
	});

	it("low data: a free account at no more than 20% of the day's start, not yet out of data", () => {
		expect(alerts.lowDataAlert(free(0.2 * 2 * GIB))).toEqual({ remainingByteCount: 0.2 * 2 * GIB });
		expect(alerts.lowDataAlert(free(300 * MIB))).toEqual({ remainingByteCount: 300 * MIB });
		// more than 20% left
		expect(alerts.lowDataAlert(free(0.2 * 2 * GIB + 1))).toBeNull();
		// out of data: the out-of-data alert says it
		expect(alerts.lowDataAlert(free(MIB - 1))).toBeNull();
		expect(alerts.lowDataAlert(free(MIB))).toEqual({ remainingByteCount: MIB });
		// never Pro
		expect(alerts.lowDataAlert({ ...PRO, balanceByteCount: 10 * GIB })).toBeNull();
		// a start the server did not give says nothing
		expect(alerts.lowDataAlert({ balanceByteCount: 10 * MIB, pro: false })).toBeNull();
		expect(alerts.lowDataAlert(null)).toBeNull();
	});

	it("a non-renewing Pro's end: every store has auto-renew off or ends at its period", () => {
		const end = NOW + 10 * DAY;
		// crypto, a gift, a manual grant: never renew; the last of them ends Pro
		expect(alerts.nonRenewingProEnd([storeWindow("solana", end, false), storeWindow("gift", end - DAY, false)])).toBe(end);
		// a Stripe subscription set to cancel
		expect(alerts.nonRenewingProEnd([storeWindow("stripe", end, true, true)])).toBe(end);
		// a store that bills again: Pro goes on
		expect(alerts.nonRenewingProEnd([storeWindow("stripe", end, true)])).toBeNull();
		expect(alerts.nonRenewingProEnd([storeWindow("gift", end, false), storeWindow("apple", end + DAY, true)])).toBeNull();
		// a store whose answer is not known is not called ending, whatever the store (P5)
		for (const store of ["google", "apple", "stripe", "gamma", "gift"]) {
			expect(alerts.nonRenewingProEnd([storeWindow(store, end, null)])).toBeNull();
		}
		// an App Store family member's Pro renews with the organizer's
		expect(alerts.nonRenewingProEnd([storeWindow("apple_family", end, false)])).toBeNull();
		// "Your year of Pro" (P6): never a store's free trial, nor a monthly
		// window that ends last; a monthly window that ends first leaves the year
		expect(alerts.nonRenewingProEnd([storeWindow("apple", end, false, false, { trial: true })])).toBeNull();
		expect(alerts.nonRenewingProEnd([storeWindow("stripe", end, true, true, { cadence: "monthly" })])).toBeNull();
		expect(
			alerts.nonRenewingProEnd([
				storeWindow("gift", end - DAY, false),
				storeWindow("stripe", end, true, true, { cadence: "monthly" }),
			]),
		).toBeNull();
		expect(
			alerts.nonRenewingProEnd([
				storeWindow("stripe", end - DAY, true, true, { cadence: "monthly" }),
				storeWindow("gift", end, false),
			]),
		).toBe(end);
		// a cadence the store did not say is not monthly
		expect(alerts.nonRenewingProEnd([storeWindow("manual", end, false, false, { cadence: "" })])).toBe(end);
		// nothing listed, nothing read, or an end that cannot be read
		expect(alerts.nonRenewingProEnd([])).toBeNull();
		expect(alerts.nonRenewingProEnd(null)).toBeNull();
		expect(alerts.nonRenewingProEnd([storeWindow("solana", Number.NaN, false)])).toBeNull();
	});

	it("a crypto Pro: the Pro that ends is paid in one of the server's one-time crypto markets", () => {
		const end = NOW + 10 * DAY;
		for (const store of ["solana", "monero", "zcash", "bittensor", "bitcoin", "ethereum", "Zcash"]) {
			expect(alerts.proEndPaidInCrypto([storeWindow(store, end, false)], end)).toBe(true);
		}
		for (const store of ["gift", "manual", "stripe", "apple", "apple_family", "google", "gamma", "x402"]) {
			expect(alerts.proEndPaidInCrypto([storeWindow(store, end, false)], end)).toBe(false);
		}
		// the window that ends last decides; a tie with a gift is not crypto
		expect(alerts.proEndPaidInCrypto([storeWindow("zcash", end, false), storeWindow("gift", end - DAY, false)], end)).toBe(
			true,
		);
		expect(alerts.proEndPaidInCrypto([storeWindow("zcash", end - DAY, false), storeWindow("gift", end, false)], end)).toBe(
			false,
		);
		expect(alerts.proEndPaidInCrypto([storeWindow("monero", end, false), storeWindow("manual", end, false)], end)).toBe(
			false,
		);
		expect(alerts.proEndPaidInCrypto([], end)).toBe(false);
		expect(alerts.proEndPaidInCrypto(null, end)).toBe(false);
	});

	it("the notification's stores (P7): gift, manual, google, apple, stripe and gamma; never a coin or x402", () => {
		const end = NOW + 10 * DAY;
		for (const store of ["gift", "manual", "google", "apple", "stripe", "gamma", "Stripe"]) {
			expect(alerts.proEndNotifies([storeWindow(store, end, false)], end)).toBe(true);
		}
		for (const store of [...alerts.CRYPTO_PRO_STORES, "x402", "apple_family", ""]) {
			expect(alerts.proEndNotifies([storeWindow(store, end, false)], end)).toBe(false);
		}
		// the window that ends then decides
		expect(alerts.proEndNotifies([storeWindow("gift", end - DAY, false), storeWindow("zcash", end, false)], end)).toBe(
			false,
		);
		expect(alerts.proEndNotifies([storeWindow("zcash", end - DAY, false), storeWindow("gift", end, false)], end)).toBe(
			true,
		);
		expect(alerts.proEndNotifies(null, end)).toBe(false);
	});

	it("Renew's destination (P9): a Stripe, App Store or Google Play subscription is managed; the rest renew through Get Pro", () => {
		const end = NOW + 10 * DAY;
		for (const store of ["stripe", "apple", "google"]) {
			expect(alerts.proEndRenew([storeWindow(store, end, false)])).toBe("manage");
			expect(alerts.proEndRenew([storeWindow("gift", end + DAY, false), storeWindow(store, end, false)])).toBe("manage");
		}
		for (const store of ["gift", "manual", "gamma", "solana", "zcash", "x402"]) {
			expect(alerts.proEndRenew([storeWindow(store, end, false)])).toBe("upgrade");
		}
		expect(alerts.proEndingRenewUrl({ endTime: end, renew: "manage" }, "https://ur.io/app/offer")).toBe(
			"https://ur.io/app/subscription",
		);
		expect(alerts.proEndingRenewUrl({ endTime: end, renew: "upgrade" }, "https://ur.io/app/offer")).toBe(
			"https://ur.io/app/offer",
		);
	});

	it("a crypto year (P8): never prompted before its paid term ends, and not at all without the term", () => {
		const graceEnd = NOW + 10 * DAY;
		const crypto = [storeWindow("zcash", graceEnd, false)];
		// the term ended 20 days ago: 14 days before the grace end
		expect(alerts.proEndPromptFrom(crypto, graceEnd, { termEndTime: NOW - 20 * DAY, graceEndTime: graceEnd })).toBe(
			graceEnd - 14 * DAY,
		);
		// a shorter grace: not before the term ends
		expect(alerts.proEndPromptFrom(crypto, graceEnd, { termEndTime: NOW + 5 * DAY, graceEndTime: graceEnd })).toBe(
			NOW + 5 * DAY,
		);
		// no term, or another credit's: no crypto prompt
		expect(alerts.proEndPromptFrom(crypto, graceEnd, null)).toBeNull();
		expect(
			alerts.proEndPromptFrom(crypto, graceEnd, { termEndTime: NOW - 400 * DAY, graceEndTime: NOW - 370 * DAY }),
		).toBeNull();
		// a gift needs no term
		expect(alerts.proEndPromptFrom([storeWindow("gift", graceEnd, false)], graceEnd, null)).toBe(graceEnd - 14 * DAY);

		expect(alerts.readProEndFrom(crypto, null)).toBeNull();
		expect(alerts.readProEndFrom(crypto, { termEndTime: NOW + 5 * DAY, graceEndTime: graceEnd })).toEqual({
			endTime: graceEnd,
			promptFrom: NOW + 5 * DAY,
			notifies: false,
			renew: "upgrade",
		});
	});

	it("Pro ending: from its prompt time until the end", () => {
		const end = (endTime: number, promptFrom = endTime - 14 * DAY) => ({
			endTime,
			promptFrom,
			notifies: true,
			renew: "upgrade" as const,
		});
		expect(alerts.proEndingAlert(true, end(NOW + 14 * DAY), NOW)).toEqual({ endTime: NOW + 14 * DAY, renew: "upgrade" });
		expect(alerts.proEndingAlert(true, end(NOW + HOUR), NOW)).toEqual({ endTime: NOW + HOUR, renew: "upgrade" });
		expect(alerts.proEndingAlert(true, end(NOW + 14 * DAY + 1), NOW)).toBeNull();
		expect(alerts.proEndingAlert(true, end(NOW), NOW)).toBeNull();
		expect(alerts.proEndingAlert(true, end(NOW + DAY, NOW + 1), NOW)).toBeNull();
		expect(alerts.proEndingAlert(false, end(NOW + DAY), NOW)).toBeNull();
		expect(alerts.proEndingAlert(true, null, NOW)).toBeNull();
	});

	it("the words: the data left in GiB or MiB, the refresh countdown, and the end date", () => {
		const getMessage = (key: string) => message(key);
		expect(alerts.formatByteCount(1.5 * GIB, "en")).toBe("1.5 GiB");
		expect(alerts.formatByteCount(12 * GIB, "en")).toBe("12 GiB");
		expect(alerts.formatByteCount(300 * MIB, "en")).toBe("300 MiB");
		expect(alerts.formatByteCount(2.25 * MIB, "en")).toBe("2.3 MiB");
		expect(alerts.formatByteCount(512 * 1024, "en")).toBe("512 KiB");
		// the reader's separators, with Western digits as the countdown has
		expect(alerts.formatByteCount(1.5 * GIB, "de")).toBe("1,5 GiB");
		expect(alerts.formatByteCount(1.5 * GIB, "ar")).toMatch(/^1[.,٫]5 GiB$/);

		const body = alerts.lowDataBody(getMessage, { remainingByteCount: 300 * MIB }, NOW, "en");
		expect(message("data_low_body")).toContain("{remaining}");
		expect(body).toContain("300 MiB");
		expect(body).toContain("5h 13m");
		expect(body).not.toMatch(/\{\w+\}/);
		// the banner keeps its Get Pro line; the notification's own body has none (decision 12)
		expect(body).toContain("UR Pro");
		const notification = alerts.lowDataNotificationBody(getMessage, { remainingByteCount: 300 * MIB }, NOW, "en");
		expect(message("data_low_notification_body")).toContain("{remaining}");
		expect(notification).toContain("300 MiB");
		expect(notification).toContain("5h 13m");
		expect(notification).not.toContain("UR Pro");
		expect(notification).not.toMatch(/\{\w+\}/);

		// the medium date style, no time (P16)
		const title = alerts.proEndingTitle(
			getMessage,
			{ endTime: Date.parse("2026-12-29T12:00:00Z"), renew: "upgrade" },
			"en",
		);
		expect(title).toContain("Dec 29, 2026");
		expect(title).not.toContain("December");
		expect(title).not.toMatch(/\{\w+\}/);
	});

	it("the banners as the background answered them", () => {
		expect(alerts.parseDataPlanAlerts({ lowData: { remainingByteCount: 5 }, proEnding: { endTime: 9 } })).toEqual({
			lowData: { remainingByteCount: 5 },
			proEnding: { endTime: 9, renew: "upgrade" },
		});
		expect(alerts.parseDataPlanAlerts({ proEnding: { endTime: 9, renew: "manage" } }).proEnding).toEqual({
			endTime: 9,
			renew: "manage",
		});
		expect(alerts.parseDataPlanAlerts(undefined)).toEqual(alerts.NO_ALERTS);
		expect(alerts.parseDataPlanAlerts({ lowData: { remainingByteCount: "5" }, proEnding: null })).toEqual(
			alerts.NO_ALERTS,
		);
	});

	it("the switch is on unless the user turned it off; off takes both notifications down (P13)", async () => {
		const clear = vi.fn<(id: string) => Promise<boolean>>(async () => true);
		Object.assign(chrome, { notifications: { create: vi.fn(), clear } });
		expect(await alerts.getDataPlanAlertsEnabled()).toBe(true);
		await alerts.setDataPlanAlertsEnabled(false);
		expect(await alerts.getDataPlanAlertsEnabled()).toBe(false);
		expect(clear.mock.calls.map((call) => call[0]).sort()).toEqual(["urnetwork-data-low", "urnetwork-pro-ending"]);
		await alerts.setDataPlanAlertsEnabled(true);
		expect(await alerts.getDataPlanAlertsEnabled()).toBe(true);
		expect(clear).toHaveBeenCalledTimes(2);
	});

	it("a banner closed stays closed for the rest of the UTC day, across restarts (P10)", async () => {
		const both = {
			lowData: { remainingByteCount: 300 * MIB },
			proEnding: { endTime: NOW + DAY, renew: "upgrade" as const },
		};
		expect(await alerts.withoutClosedBanners(both, NOW)).toEqual(both);

		await alerts.closeDataPlanBanner("lowData", NOW);
		expect(await alerts.withoutClosedBanners(both, NOW)).toEqual({ ...both, lowData: null });
		// 00:00 UTC: back
		const midnight = Date.parse("2026-12-16T00:00:00Z");
		expect(await alerts.withoutClosedBanners(both, midnight - 1)).toEqual({ ...both, lowData: null });
		expect(await alerts.withoutClosedBanners(both, midnight)).toEqual(both);

		await alerts.closeDataPlanBanner("proEnding", NOW);
		expect(await alerts.withoutClosedBanners(both, NOW)).toEqual(alerts.NO_ALERTS);
	});

	it("sign-out takes both notifications down and forgets their state, keeping the switch (P12, P13)", async () => {
		const clear = vi.fn<(id: string) => Promise<boolean>>(async () => true);
		Object.assign(chrome, { notifications: { create: vi.fn(), clear } });
		await chrome.storage.local.set({
			[alerts.STORAGE_KEY_DATA_PLAN_ALERTS_ENABLED]: false,
			[alerts.STORAGE_KEY_DATA_LOW_NOTIFIED_DAY]: 20437,
			[alerts.STORAGE_KEY_PRO_ENDING_NOTIFIED_END]: NOW + DAY,
			[alerts.STORAGE_KEY_PRO_ENDING_READING]: { networkId: NETWORK_ID, readAt: NOW, end: null },
			[alerts.STORAGE_KEY_DATA_LOW_CLOSED_DAY]: 20437,
			[alerts.STORAGE_KEY_PRO_ENDING_CLOSED_DAY]: 20437,
		});

		await alerts.resetDataPlanAlerts();

		expect(clear.mock.calls.map((call) => call[0]).sort()).toEqual(["urnetwork-data-low", "urnetwork-pro-ending"]);
		expect(await chrome.storage.local.get(null)).toEqual({ [alerts.STORAGE_KEY_DATA_PLAN_ALERTS_ENABLED]: false });
	});
});

describe("the background's check", () => {
	let mock: ChromeMock;
	let check: typeof import("../src/utils/data-plan-alerts-check");
	let alerts: typeof import("../src/utils/data-plan-alerts");
	const api = {
		subscriptionBalance: vi.fn(),
		subscriptionWindows: vi.fn(),
	};
	const permission = { granted: true };
	let notifications: { create: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> };
	let request: ReturnType<typeof vi.fn>;
	let connected: boolean;

	const deps = () => ({
		getMessage: (key: string) => message(key),
		language: () => "en",
		connected: async () => connected,
	});
	const posted = (id: string) => notifications.create.mock.calls.filter((call) => call[0] === id);

	beforeEach(async () => {
		vi.resetModules();
		mock = installChromeMock();
		permission.granted = true;
		connected = true;
		notifications = { create: vi.fn(async (id: string) => id), clear: vi.fn(async () => true) };
		request = vi.fn(async () => true);
		Object.assign(mock.chrome, {
			permissions: { contains: vi.fn(async () => permission.granted), request },
			notifications,
		});
		api.subscriptionBalance = vi.fn(async () => free(300 * MIB));
		api.subscriptionWindows = vi.fn(async () => [storeWindow("gift", NOW + 10 * DAY, false)]);
		vi.doMock("../src/bridge/api", () => ({
			subscriptionBalance: (...args: unknown[]) => api.subscriptionBalance(...args),
			subscriptionWindows: (...args: unknown[]) => api.subscriptionWindows(...args),
			issueWelcomeOffer: vi.fn(async () => null),
		}));
		mock.seedStorage({ by_jwt: JWT });
		check = await import("../src/utils/data-plan-alerts-check");
		alerts = await import("../src/utils/data-plan-alerts");
	});

	afterEach(() => {
		vi.doUnmock("../src/bridge/api");
	});

	it("low data while connected: one notification a UTC day, and the banner", async () => {
		expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ lowData: "posted" });
		expect(posted("urnetwork-data-low")).toHaveLength(1);
		expect(posted("urnetwork-data-low")[0][1]).toMatchObject({
			type: "basic",
			title: message("data_low_title"),
		});
		expect(posted("urnetwork-data-low")[0][1].message).toContain("300 MiB");
		// the balance and the refresh only: Get Pro is the popup banner's (owner decision 12)
		expect(posted("urnetwork-data-low")[0][1].message).not.toContain("UR Pro");

		// the rest of the day: shown, not posted again
		expect(await check.runDataPlanAlerts(deps(), NOW + 15 * 60_000)).toMatchObject({ lowData: "shown" });
		expect(await check.runDataPlanAlerts(deps(), NOW + 5 * HOUR)).toMatchObject({ lowData: "shown" });
		expect(posted("urnetwork-data-low")).toHaveLength(1);

		// the next UTC day's low data notifies again
		expect(await check.runDataPlanAlerts(deps(), NOW + 6 * HOUR)).toMatchObject({ lowData: "posted" });
		expect(posted("urnetwork-data-low")).toHaveLength(2);
		// the permission was never asked for
		expect(request).not.toHaveBeenCalled();
	});

	it("data that refreshed takes the low-data notification down", async () => {
		await check.runDataPlanAlerts(deps(), NOW);
		api.subscriptionBalance = vi.fn(async () => free(2 * GIB));

		expect(await check.runDataPlanAlerts(deps(), NOW + 6 * HOUR)).toMatchObject({ lowData: null });
		expect(notifications.clear).toHaveBeenCalledWith("urnetwork-data-low");
	});

	it("the switch off, or no permission: no notification, and the banners still show", async () => {
		await alerts.setDataPlanAlertsEnabled(false);
		expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ lowData: "shown" });
		expect(notifications.create).not.toHaveBeenCalled();
		expect((await check.dataPlanAlerts(NOW)).lowData).toEqual({ remainingByteCount: 300 * MIB });

		await alerts.setDataPlanAlertsEnabled(true);
		permission.granted = false;
		expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ lowData: "shown" });
		expect(notifications.create).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();

		// granted later the same day: posted then
		permission.granted = true;
		expect(await check.runDataPlanAlerts(deps(), NOW + 60_000)).toMatchObject({ lowData: "posted" });
	});

	it("a browser with no notifications posts nothing", async () => {
		Object.assign(mock.chrome, { notifications: undefined });
		expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ lowData: "shown" });
	});

	it("not connected here: no low-data notification, and the balance read at most every 12 hours", async () => {
		connected = false;

		expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: null });
		expect(api.subscriptionBalance).toHaveBeenCalledTimes(1);
		// a free network's details are never read
		expect(api.subscriptionWindows).not.toHaveBeenCalled();

		await check.runDataPlanAlerts(deps(), NOW + 15 * 60_000);
		await check.runDataPlanAlerts(deps(), NOW + 11 * HOUR);
		expect(api.subscriptionBalance).toHaveBeenCalledTimes(1);

		await check.runDataPlanAlerts(deps(), NOW + 12 * HOUR);
		expect(api.subscriptionBalance).toHaveBeenCalledTimes(2);
		expect(notifications.create).not.toHaveBeenCalled();
	});

	it("Pro that will not renew: one notification at the 14-day mark, and the banner", async () => {
		api.subscriptionBalance = vi.fn(async () => PRO);
		const end = NOW + 10 * DAY;

		expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: "posted" });
		expect(api.subscriptionWindows).toHaveBeenCalledWith(JWT);
		expect(posted("urnetwork-pro-ending")).toHaveLength(1);
		expect(posted("urnetwork-pro-ending")[0][1]).toMatchObject({
			// the end date in the reader's time zone
			title: expect.stringContaining(alerts.formatEndDate(end, "en")),
			message: message("pro_ending_body"),
		});
		expect(alerts.formatEndDate(end, "en")).toMatch(/^Dec 2[56], 2026$/);
		expect((await check.dataPlanAlerts(NOW)).proEnding).toEqual({ endTime: end, renew: "upgrade" });

		// every later check: shown, not posted again, and the details read again
		// only after 12 hours
		for (const at of [NOW + HOUR, NOW + 13 * HOUR, NOW + 2 * DAY, NOW + 9 * DAY]) {
			expect(await check.runDataPlanAlerts(deps(), at)).toMatchObject({ proEnding: "shown" });
		}
		expect(posted("urnetwork-pro-ending")).toHaveLength(1);
		expect(api.subscriptionWindows).toHaveBeenCalledTimes(4);

		// over: no banner
		expect(await check.runDataPlanAlerts(deps(), end + 1)).toMatchObject({ proEnding: null });
	});

	it("crypto Pro: the banner and no notification; gift, manual, store and gamma windows get one (P7)", async () => {
		const end = NOW + 10 * DAY;
		// the paid year ended 20 days ago; its 30-day grace ends with Pro
		api.subscriptionBalance = vi.fn(async () => ({
			...PRO,
			cryptoTerm: { termEndTime: end - 30 * DAY, graceEndTime: end },
		}));
		const reset = () => {
			mock.storageData.delete(alerts.STORAGE_KEY_PRO_ENDING_READING);
			mock.storageData.delete(alerts.STORAGE_KEY_PRO_ENDING_NOTIFIED_END);
			notifications.create.mockClear();
		};

		// the server mails a crypto Pro's ending at 14 and 2 days (ZCASH-CONTRACT.md §6.2)
		for (const store of alerts.CRYPTO_PRO_STORES) {
			reset();
			api.subscriptionWindows = vi.fn(async () => [storeWindow(store, end, false)]);
			for (const at of [NOW, NOW + 13 * HOUR, NOW + 8 * DAY]) {
				expect(await check.runDataPlanAlerts(deps(), at)).toEqual({ lowData: null, proEnding: "shown" });
			}
			// not connected: the kept reading decides, and still posts nothing
			connected = false;
			expect(await check.runDataPlanAlerts(deps(), NOW + 8 * DAY + HOUR)).toEqual({ lowData: null, proEnding: "shown" });
			connected = true;
			expect((await check.dataPlanAlerts(NOW)).proEnding).toEqual({ endTime: end, renew: "upgrade" });
			expect(notifications.create).not.toHaveBeenCalled();
		}

		// x402 decides nothing for itself: the banner only
		reset();
		api.subscriptionWindows = vi.fn(async () => [storeWindow("x402", end, false)]);
		expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: "shown" });
		expect(notifications.create).not.toHaveBeenCalled();

		// each runs past a crypto term that ends a day earlier
		for (const [entry, renew] of [
			[storeWindow("gift", end, false), "upgrade"],
			[storeWindow("manual", end, false), "upgrade"],
			[storeWindow("gamma", end, false), "upgrade"],
			[storeWindow("stripe", end, true, true), "manage"],
			[storeWindow("apple", end, false), "manage"],
			[storeWindow("google", end, false), "manage"],
		] as const) {
			reset();
			api.subscriptionWindows = vi.fn(async () => [storeWindow("solana", end - DAY, false), entry]);
			expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: "posted" });
			expect(posted("urnetwork-pro-ending")).toHaveLength(1);
			expect((await check.dataPlanAlerts(NOW)).proEnding).toEqual({ endTime: end, renew });
		}
	});

	it("a crypto year is never prompted before its paid term ends, nor without the balance's term (P8)", async () => {
		const graceEnd = NOW + 10 * DAY;
		const termEnd = NOW + 3 * DAY;
		api.subscriptionWindows = vi.fn(async () => [storeWindow("zcash", graceEnd, false)]);

		// no term in the balance (an older server): no crypto prompt
		api.subscriptionBalance = vi.fn(async () => PRO);
		expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: null });
		expect((await check.dataPlanAlerts(NOW)).proEnding).toBeNull();

		// a 7-day grace: inside the 14 days, but the paid year runs 3 days more
		mock.storageData.delete(alerts.STORAGE_KEY_PRO_ENDING_READING);
		api.subscriptionBalance = vi.fn(async () => ({ ...PRO, cryptoTerm: { termEndTime: termEnd, graceEndTime: graceEnd } }));
		expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: null });
		expect((await check.dataPlanAlerts(termEnd - 1)).proEnding).toBeNull();
		expect((await check.dataPlanAlerts(termEnd)).proEnding).toEqual({ endTime: graceEnd, renew: "upgrade" });
		expect(notifications.create).not.toHaveBeenCalled();
	});

	it("a renewal takes the Pro-ending notification down at the next details read, the popup's too (P12)", async () => {
		api.subscriptionBalance = vi.fn(async () => PRO);
		expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ proEnding: "posted" });
		notifications.clear.mockClear();

		// renewed: the next read finds a subscription that bills again
		api.subscriptionWindows = vi.fn(async () => [storeWindow("stripe", NOW + 365 * DAY, true)]);
		expect((await check.dataPlanAlerts(NOW + 13 * HOUR)).proEnding).toBeNull();
		expect(notifications.clear).toHaveBeenCalledWith("urnetwork-pro-ending");

		// and a run while not connected, on that reading, keeps it down
		notifications.clear.mockClear();
		connected = false;
		expect(await check.runDataPlanAlerts(deps(), NOW + 14 * HOUR)).toEqual({ lowData: null, proEnding: null });
		expect(notifications.clear).toHaveBeenCalledWith("urnetwork-pro-ending");
	});

	it("a banner closed today is left out of the popup's banners, and its notification is not affected (P10)", async () => {
		api.subscriptionBalance = vi.fn(async () => PRO);
		await alerts.closeDataPlanBanner("proEnding", NOW);

		expect((await check.dataPlanAlerts(NOW)).proEnding).toBeNull();
		expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ proEnding: "posted" });
		expect((await check.dataPlanAlerts(Date.parse("2026-12-16T00:00:00Z"))).proEnding).toEqual({
			endTime: NOW + 10 * DAY,
			renew: "upgrade",
		});
	});

	it("Pro more than 14 days from its end: nothing yet; then once inside them", async () => {
		api.subscriptionBalance = vi.fn(async () => PRO);
		api.subscriptionWindows = vi.fn(async () => [storeWindow("gift", NOW + 20 * DAY, false)]);

		expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ proEnding: null });
		expect(await check.runDataPlanAlerts(deps(), NOW + 6 * DAY + 12 * HOUR)).toMatchObject({
			proEnding: "posted",
		});
	});

	it("Pro that renews, or whose store did not answer: nothing", async () => {
		api.subscriptionBalance = vi.fn(async () => PRO);
		for (const windows of [[storeWindow("stripe", NOW + DAY, true)], [storeWindow("apple", NOW + DAY, null)], null]) {
			mock.storageData.delete(alerts.STORAGE_KEY_PRO_ENDING_READING);
			api.subscriptionWindows = vi.fn(async () => windows);
			expect(await check.runDataPlanAlerts(deps(), NOW)).toMatchObject({ proEnding: null });
			expect((await check.dataPlanAlerts(NOW)).proEnding).toBeNull();
		}
		expect(notifications.create).not.toHaveBeenCalled();
	});

	it("another network's reading is not used", async () => {
		api.subscriptionBalance = vi.fn(async () => PRO);
		mock.seedStorage({
			[alerts.STORAGE_KEY_PRO_ENDING_READING]: {
				networkId: OTHER_NETWORK_ID,
				readAt: NOW,
				end: { endTime: NOW + DAY, promptFrom: NOW - 13 * DAY, notifies: true, renew: "upgrade" },
			},
		});
		api.subscriptionWindows = vi.fn(async () => [storeWindow("stripe", NOW + DAY, true)]);

		expect((await check.dataPlanAlerts(NOW)).proEnding).toBeNull();
		expect(api.subscriptionWindows).toHaveBeenCalledTimes(1);
	});

	it("signed out, or a balance that did not come back: nothing, and the popup shows no banner", async () => {
		api.subscriptionBalance = vi.fn(async () => null);
		expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: null });
		expect(await check.dataPlanAlerts(NOW)).toEqual(alerts.NO_ALERTS);

		mock.storageData.delete("by_jwt");
		api.subscriptionBalance = vi.fn(async () => free(300 * MIB));
		expect(await check.runDataPlanAlerts(deps(), NOW)).toEqual({ lowData: null, proEnding: null });
		expect(await check.dataPlanAlerts(NOW)).toEqual(alerts.NO_ALERTS);
		expect(api.subscriptionBalance).not.toHaveBeenCalled();
	});

	it("the popup's banners: low data for a free account", async () => {
		expect(await check.dataPlanAlerts(NOW)).toEqual({
			lowData: { remainingByteCount: 300 * MIB },
			proEnding: null,
		});
		// reading the banners posts nothing
		expect(notifications.create).not.toHaveBeenCalled();
	});
});
