// The popup's connect screen (popup/components/ConnectScreen.tsx), rendered to
// html with react-dom/server: the first render, before any effect has run,
// which is what the popup shows until its reads answer. The screen's hooks are
// replaced at the module boundary so each test chooses the connection's state:
// what the connection manager reports (utils/connection-manager.ts), an empty
// location list, and a signed-in user. Its text comes from the extension's
// generated catalogs (public/_locales, through the chrome mock's i18n).
//
// - waiting (a proxy that is set and does not answer; "degraded" until
//   2026-12-16): the popup showed "Reconnecting..." with a spinner, in the
//   status line and above the button, while the reason the manager set was
//   never shown, and nothing reconnects (utils/proxy-health.ts). It shows why
//   pages don't load, and the status line says it is finding providers.
// - before the stored kill switch is read the toggle rendered on, though the
//   setting is off unless turned on; the location sync toggle rendered off
//   whatever was stored. Neither toggle now shows a state until its setting is
//   read.
//
// Owner rule 2026-12-16 (connect/CODESTYLE.md, "Connected apps hold traffic
// until a provider is available"): a connected browser's traffic waits at the
// proxy for a provider. The waiting state says so with no word of the kill
// switch (it used to name it as what kept the browser offline). The kill
// switch itself is gone from the popup (owner, 2026-12-16): it had no case left
// to decide.
//
// Owner approval 2026-11-11:
// - a location change that failed with the previous proxy still set showed
//   Disconnected and Connect (B3): it shows Connected, the reason, and
//   Disconnect;
// - out of data shows the out-of-data alert (A);
// - another extension, or policy, holding the proxy setting says so (B2);
// - the status labels and messages were English in every language (B6).
//
// Owner, 2026-11-11 ("accept recommendation a"): the out-of-data
// notification's permission is optional and was never asked for. While the
// browser can be asked and has not granted it, the screen offers Turn on
// alerts: in the out-of-data alert while that shows, under the settings
// toggles otherwise, and nowhere once granted.
//
// Owner, 2026-12-15 (monetize SPEC.md D2–D4): a free account out of data is
// offered Pro first (the welcome offer, else the regular trial), never data
// packs; Pro at its plan's data is offered Buy data. Low data (free) and a
// Pro ending (non-renewing Pro) show banners, and a "Data and plan alerts"
// switch decides whether they also notify.
//
// Owner, 2026-12-17 ("Submit, add WebRTC fix"): while the extension's proxy
// is set, WebRTC is held to it (utils/privacy-settings.ts). When another
// extension or policy keeps the browser's WebRTC setting, or the browser did
// not take the extension's value, the screen says that sites can still see
// the real IP address through WebRTC, rather than nothing.
import { readdirSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type FC } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { installChromeMock, message, type ChromeMock } from "./chrome-mock";
import type {
	BlockedProxy,
	ClientLimitAlert,
	ConnectionStatus,
	OutOfBalanceAlert,
} from "../src/utils/connection-manager";
import type { AlertsPermission } from "../src/utils/use-alerts-permission";
import type { DataPlanAlerts } from "../src/utils/data-plan-alerts";
import type { OutOfDataOffer } from "../src/utils/out-of-data-offer";
import type { WebRtcProtection } from "../src/utils/privacy-settings";
import {
	NO_HOSTED_PROXIES_VIEW as NO_HOSTED,
	NO_PRO_STEP,
	type HostedProxiesView,
} from "../src/utils/hosted-proxies";
import { PLAIN_OFFER, TRIAL_OFFER, welcomeOffer } from "./hosted-proxies-fixtures";

const LIMIT =
	"Your plan's limit of 5 active proxies is reached. Remove a proxy to create another, or upgrade to UR Pro for more.";
const NO_PROVIDERS = "No providers are available at that location.";

const connection: {
	status: ConnectionStatus;
	error: string | null;
	signInRequired: boolean;
	outOfBalance: OutOfBalanceAlert | null;
	clientLimit: ClientLimitAlert | null;
	blocked: BlockedProxy | null;
} = { status: "idle", error: null, signInRequired: false, outOfBalance: null, clientLimit: null, blocked: null };

vi.mock("@/utils/use-connection-manager", () => ({
	useConnectionManager: () => ({
		status: connection.status,
		error: connection.error,
		signInRequired: connection.signInRequired,
		outOfBalance: connection.outOfBalance,
		clientLimit: connection.clientLimit,
		blocked: connection.blocked,
		connect: async () => "connected",
		disconnect: async () => {},
		endSession: async () => {},
		reattach: async () => {},
		onProxyChange: () => {},
	}),
}));
vi.mock("@/utils/use-provider-list-enhanced", () => ({
	useProviderListEnhanced: () => ({
		query: "",
		setQuery: () => {},
		filteredLocations: {},
		error: null,
		loading: true,
		retry: () => {},
	}),
}));
// whether the network token is at hand
const signIn = { tokenHeld: true };
vi.mock("@/utils/use-sign-in", () => ({
	useSignIn: () => ({ signedIn: true, tokenHeld: signIn.tokenHeld }),
}));
// the notifications permission as the screen's hook reports it
const alerts: { permission: AlertsPermission } = { permission: "unread" };
vi.mock("@/utils/use-alerts-permission", () => ({
	useAlertsPermission: () => ({ permission: alerts.permission, requesting: false, turnOn: () => {} }),
}));
// the banners, the free account's Pro offer and the alerts switch, as the
// background and storage answered them
const dataPlan: { alerts: DataPlanAlerts; offer: OutOfDataOffer | null; setting: boolean | null } = {
	alerts: { lowData: null, proEnding: null },
	offer: null,
	setting: null,
};
vi.mock("@/utils/use-data-plan-alerts", () => ({
	useDataPlanAlerts: () => dataPlan.alerts,
	useOutOfDataOffer: (active: boolean) => (active ? dataPlan.offer : null),
	useDataPlanAlertsSetting: () => ({
		setting: { value: dataPlan.setting, saving: false, failed: false },
		toggle: () => {},
	}),
	requestOutOfDataOffer: async () => ({ kind: "trial" }),
	openProOfferAfterIssue: async () => {},
	openBuyDataAfterDisconnect: async () => {},
}));

// what WebRTC is held to, as the background answers it while connected
const webRtc: { protection: WebRtcProtection | null; connected: boolean | null } = {
	protection: null,
	connected: null,
};
vi.mock("@/utils/use-webrtc-protection", () => ({
	useWebRtcProtection: (connected: boolean) => {
		webRtc.connected = connected;
		return connected ? webRtc.protection : null;
	},
}));

// hosted proxies as a part of Pro, as kept from the server's word
const hosted: { view: HostedProxiesView; settling: boolean; opened: boolean } = {
	view: NO_HOSTED,
	settling: false,
	opened: false,
};
vi.mock("@/utils/use-hosted-proxies", () => ({
	useHostedProxies: () => ({
		...hosted,
		closeGrace: () => {},
		skip: () => {},
		open: () => {},
		refused: () => {},
		pay: () => {},
		notPaid: () => {},
	}),
}));

let ConnectScreen: FC;
let mock: ChromeMock;

beforeAll(async () => {
	installChromeMock();
	({ ConnectScreen } = await import("../src/popup/components/ConnectScreen"));
});

beforeEach(() => {
	mock = installChromeMock();
	connection.status = "idle";
	connection.error = null;
	connection.signInRequired = false;
	signIn.tokenHeld = true;
	connection.outOfBalance = null;
	connection.clientLimit = null;
	connection.blocked = null;
	alerts.permission = "unread";
	dataPlan.alerts = { lowData: null, proEnding: null };
	dataPlan.offer = null;
	dataPlan.setting = null;
	webRtc.protection = null;
	webRtc.connected = null;
	hosted.view = NO_HOSTED;
	hosted.settling = false;
	hosted.opened = false;
});

// the html with the entities react-dom/server escapes text with decoded
function render(): string {
	return renderToString(createElement(MemoryRouter, null, createElement(ConnectScreen)))
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

// the opening tag of the toggle labelled `label`
function toggle(html: string, label: string): string {
	const tag = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];
	expect(tag, `no toggle labelled ${label}`).toBeDefined();
	return tag ?? "";
}

// the text of each of the screen's buttons
function buttons(html: string): string[] {
	return [...html.matchAll(/<ur-button[^>]*>([\s\S]*?)<\/ur-button>/g)].map((m) =>
		m[1].replace(/<[^>]*>/g, "").trim(),
	);
}

// the status line at the popup's foot
function statusLine(html: string): string {
	return html.match(/data-testid="connection-status"[^>]*>([^<]*)</)?.[1] ?? "";
}

// a link's href by its text
function link(html: string, text: string): string | undefined {
	return html.match(new RegExp(`<a[^>]*href="([^"]*)"[^>]*>${text}</a>`))?.[1];
}

// how many times html carries a marker
function count(html: string, marker: string): number {
	return html.split(marker).length - 1;
}

const TURN_ON_ALERTS = 'data-testid="turn-on-alerts"';
const TURN_ON_ALERTS_ROW = 'data-testid="turn-on-alerts-row"';

describe("popup connect screen", () => {
	// The first check after a connect found no answer in time (extension#27),
	// or the checks found the proxy unreachable: the same state either way,
	// whatever the kill switch says.
	it("waiting for a provider: says pages won't load until one answers, with Disconnect and no reconnect", () => {
		expect(message("extension_waiting_for_provider_held")).toBe(
			"Pages won't load in this browser until a provider answers or you disconnect.",
		);
		connection.status = "waiting";

		const html = render();

		expect(statusLine(html)).toBe("Finding providers…");
		const note = html.match(/data-testid="waiting-for-provider"[^>]*>([^<]*)</)?.[1];
		expect(note).toBe(message("extension_waiting_for_provider_held"));
		// not the kill switch's doing, and not a fallback
		expect(html).not.toContain("The kill switch keeps the browser offline");
		expect(html).not.toContain("Proxy active but network unreachable.");
		expect(html).not.toContain("Reconnecting");
		// the browser is still set to the proxy: disconnecting is how to leave it
		expect(buttons(html)).toContain("Disconnect");
		expect(buttons(html)).not.toContain("Connect");
	});

	// Owner approval 2026-12-21: the network's connected devices fill its
	// plan's limit, and the platform refuses the extension's proxy. The popup
	// said it was waiting for a provider; it says the device limit is reached,
	// with the apps' approved strings, and the proxy holds as for any failure.
	describe("the device limit", () => {
		it("the free plan: Device limit reached, Get Pro or disconnect another device, and Disconnect first", () => {
			connection.status = "client_limit";
			connection.clientLimit = { prompt: "upgrade", held: true };

			const html = render();

			expect(statusLine(html)).toBe("Device limit reached");
			expect(html).toContain('data-testid="client-limit-notice"');
			expect(html).toContain('data-client-limit-prompt="upgrade"');
			expect(html).toContain(message("client_limit_upgrade_message"));
			expect(message("client_limit_upgrade_message")).toBe(
				"Your free plan connects a limited number of devices at once. Upgrade to UR Pro to connect more, or disconnect URnetwork on another device.",
			);
			expect(html).toContain(message("insufficient_balance_disconnect_first"));
			// the apps' entry point for the client limit's Get Pro
			expect(link(html, "Get Pro")).toBe("https://ur.io/app/offer?entry=feature_gate");
			// not the wait for a provider, and not the popup's own reachability warning
			expect(statusLine(html)).not.toBe("Finding providers…");
			expect(html).not.toContain('data-testid="waiting-for-provider"');
			expect(html).not.toContain(message("extension_proxy_active_network_unreachable"));
			expect(buttons(html)).toContain("Disconnect");
			expect(buttons(html)).not.toContain("Connect");
		});

		it("Pro at its limit, or an Embed allowance: free a slot, never Get Pro", () => {
			connection.status = "client_limit";
			connection.clientLimit = { prompt: "remove_client", held: true };

			const html = render();

			expect(statusLine(html)).toBe("Device limit reached");
			expect(html).toContain(message("client_limit_remove_client_message"));
			expect(html).not.toContain(message("client_limit_upgrade_message"));
			expect(link(html, "Get Pro")).toBeUndefined();
			expect(html).not.toContain("ur.io/app/offer");
			expect(buttons(html)).toContain("Disconnect");
		});

		it("after the user disconnected: the notice and its Get Pro stay, with Connect, and no Disconnect-first line", () => {
			connection.status = "idle";
			connection.clientLimit = { prompt: "upgrade", held: false };

			const html = render();

			expect(statusLine(html)).toBe("Disconnected");
			expect(html).toContain('data-client-limit-held="false"');
			expect(link(html, "Get Pro")).toBe("https://ur.io/app/offer?entry=feature_gate");
			expect(html).not.toContain(message("insufficient_balance_disconnect_first"));
			expect(buttons(html)).toContain("Connect");
		});

		it("after a location change failed: the reason, and no claim it is still connected there", () => {
			connection.status = "client_limit";
			connection.clientLimit = { prompt: "upgrade", held: true };
			connection.error = LIMIT;

			const html = render();

			expect(html).toContain(LIMIT);
			expect(html).not.toContain(message("extension_location_unchanged"));
		});

		it("in the browser's language", () => {
			mock.setLocale("de");
			connection.status = "client_limit";
			connection.clientLimit = { prompt: "upgrade", held: true };

			const html = render();

			expect(statusLine(html)).toBe(message("client_limit_reached", "de"));
			expect(html).toContain(message("client_limit_upgrade_message", "de"));
			expect(html).not.toContain(message("client_limit_upgrade_message"));
		});
	});

	// The Pro step (utils/hosted-proxies.ts), in place of the screen: a state
	// with one way on, and no error. What it offers when is the sdk's
	// (tests/pro-step.test.ts goes through it).
	describe("the Pro step", () => {
		const STEP = 'data-testid="pro-step"';
		// one button for everyone, with and without a trial
		const GET_UR_PRO = "Get UR Pro";
		const NOTICE = 'data-testid="hosted-proxies-grace"';
		const told = { ...NO_HOSTED, networkId: "network-1", networkName: "testnet" };
		const proRequired: HostedProxiesView = {
			...told,
			step: { ...NO_PRO_STEP, step: "pro_required", sells: true },
			proRequired: true,
			offer: TRIAL_OFFER,
		};
		// noon UTC: the same day in every time zone the tests run in
		const end = Date.UTC(2030, 0, 31, 12);
		const grace: HostedProxiesView = {
			...told,
			step: { ...NO_PRO_STEP, step: "grace", canSkip: true, sells: true },
			offer: TRIAL_OFFER,
			endTime: end,
			graceEndTime: end,
		};
		// the texts of the plain buttons
		const links = (html: string) =>
			[...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1].replace(/<[^>]*>/g, "").trim());

		it("takes the screen's place while the server refuses: no Connect, no Retry, no error", () => {
			hosted.view = proRequired;
			for (const [status, error] of [
				["idle", null],
				["loading", null],
				["connecting", null],
				["error", LIMIT],
			] as const) {
				connection.status = status;
				connection.error = error;

				const html = render();

				expect(html, status).toContain(STEP);
				expect(html, status).toContain(message("extension_pro_required"));
				expect(html, status).toContain(message("pro_benefits_with_extension"));
				expect(buttons(html), status).toEqual([GET_UR_PRO]);
				expect(html, status).not.toContain(LIMIT);
				expect(html, status).not.toContain("--ur-color-coral");
				// it was not connected: nothing changed for its traffic
				expect(html, status).not.toContain(message("extension_traffic_direct_now"));
				// the server refuses it, so there is no way round it, and it says what else there is
				expect(links(html), status).toEqual([message("switch_account"), message("sign_out")]);
				expect(link(html, message("site_connect_free_app_title")), status).toBe("https://ur.io/install");
			}
			expect(message("extension_pro_required")).toBe("Connect this browser with UR Pro.");
			expect(message("become_supporter")).toBe(GET_UR_PRO);
		});

		it("not by itself without the token, which a payment could not end: Connect stays, and asks for the sign-in", () => {
			signIn.tokenHeld = false;
			hosted.view = proRequired;
			expect(render()).not.toContain(STEP);
			expect(buttons(render())).toContain("Connect");

			connection.status = "error";
			connection.error = message("api_error_sign_in_again");
			connection.signInRequired = true;
			expect(render()).not.toContain(STEP);
			expect(buttons(render())).toContain("Sign in");

			// opened from the small notice
			hosted.view = grace;
			hosted.opened = true;
			expect(render()).toContain(STEP);
		});

		it("the trial: its length, what follows it and how to cancel, before the button, in the server's numbers", () => {
			hosted.view = proRequired;
			const html = render();
			const terms = html.indexOf("9 days free, then $48/year. Cancel anytime.");
			const cancel = html.indexOf("Cancel at ur.io/app/subscription before the trial ends and you won't be charged.");
			expect(terms).toBeGreaterThan(0);
			expect(cancel).toBeGreaterThan(terms);
			expect(html.indexOf(GET_UR_PRO)).toBeGreaterThan(cancel);
			expect(html).toContain("Opens ur.io in a new tab, signed in to testnet.");
			expect(html).not.toMatch(/\{\w+\}/);
		});

		// 14 days is the trial the server states. Until 2026-12-22 every number
		// had the text of one form: Arabic read "14 يوم", the form for a hundred.
		it("the trial's length with the word its language uses for that number", () => {
			for (const [locale, trialDays, words] of [
				["ar", 14, "14 يومًا مجانًا، ثم"],
				["ar", 3, "3 أيام مجانًا، ثم"],
				["ar", 1, "يوم واحد مجانًا، ثم"],
				["ar", 100, "100 يوم مجانًا، ثم"],
				["ru", 14, "14 дней бесплатно, далее"],
				["ru", 3, "3 дня бесплатно, далее"],
				["fr", 1, "1 jour gratuit, puis"],
				["ja", 14, "14日間無料、その後"],
				["en", 1, "1 day free, then"],
				["en", 14, "14 days free, then"],
			] as const) {
				mock.setLocale(locale);
				hosted.view = { ...proRequired, offer: { ...TRIAL_OFFER, trialDays } };
				expect(render(), `${locale} ${trialDays}`).toContain(words);
			}
			mock.setLocale("ar");
			hosted.view = {
				...proRequired,
				offer: { ...TRIAL_OFFER, trialDays: 14, firstYearPrice: 36, termsKey: "offer_terms_first_year" },
			};
			expect(render()).toContain("14 يومًا مجانًا، ثم");
		});

		it("the welcome offer, in the words and the order of every other surface, with its end as a date and time", () => {
			hosted.view = { ...proRequired, offer: welcomeOffer(end) };
			const html = render();
			const order = [
				"Welcome offer",
				"25% off your first year",
				"9 days free, then $36 for your first year, then $48/year. Cancel anytime.",
				'data-testid="pro-step-offer-end"',
				GET_UR_PRO,
			].map((text) => html.indexOf(text));
			expect(Math.min(...order)).toBeGreaterThan(0);
			expect(order).toEqual([...order].sort((a, b) => a - b));
			expect(html).toMatch(/Available until [^<]*2030[^<]*\d:\d\d/);
			expect(buttons(html)).toEqual([GET_UR_PRO]);
			expect(html).not.toMatch(/\{\w+\}/);
			// one trial is offered, not two
			expect(html).not.toMatch(/months? (of Pro )?free/i);
		});

		it("the welcome offer without a trial, and one whose percent is not known", () => {
			hosted.view = {
				...proRequired,
				offer: {
					...welcomeOffer(end),
					trialDays: 0,
					buttonKey: "get_pro",
					termsKey: "plan_terms_first_year_billed_today",
					noteKey: "trial_used_account_note",
				},
			};
			let html = render();
			expect(html).toContain("$36 billed today for your first year, then $48/year. Cancel anytime.");
			expect(html).toContain("This account already had its free trial.");
			expect(html).toContain("25% off your first year");
			expect(buttons(html)).toEqual([GET_UR_PRO]);

			hosted.view = { ...proRequired, offer: { ...welcomeOffer(end), percentOff: 0, buttonKey: "start_free_trial" } };
			html = render();
			expect(html).toContain("then $36 for your first year");
			expect(html).not.toContain("% off");
		});

		it("without the welcome offer: not a word of one", () => {
			for (const offer of [TRIAL_OFFER, PLAIN_OFFER, null]) {
				hosted.view = { ...proRequired, offer };
				const html = render();
				expect(html).not.toContain('data-testid="pro-step-offer"');
				expect(html).not.toContain('data-testid="pro-step-offer-end"');
				expect(html).not.toContain("your first year");
			}
		});

		// one free trial per card and per account (owner 2026-12-22)
		it("a trial comes with its rule, under the price", () => {
			hosted.view = { ...proRequired, offer: TRIAL_OFFER };
			const html = render();
			expect(html).toContain("One free trial per account and per card.");
			expect(html.indexOf('data-testid="pro-step-trial-note"')).toBeGreaterThan(html.indexOf("pro-step-price"));
		});

		it("no trial from the server: the same button, and not a word of a trial", () => {
			hosted.view = { ...proRequired, offer: PLAIN_OFFER };
			const html = render();
			expect(buttons(html)).toEqual([GET_UR_PRO]);
			expect(html).toContain("$48 billed today, then every year. Cancel anytime.");
			expect(html).not.toContain('data-testid="pro-step-cancel"');
			expect(html).not.toContain('data-testid="pro-step-trial-note"');
			expect(html).not.toContain(message("start_free_trial"));
		});

		it("no price from the server: none is said, and Pro is offered all the same", () => {
			for (const offer of [null, { ...TRIAL_OFFER, termsKey: "" as const }]) {
				hosted.view = { ...proRequired, offer };
				const html = render();
				expect(html).toContain(message("extension_pro_price_on_site"));
				expect(html).not.toContain("$");
				expect(buttons(html)).toEqual([GET_UR_PRO]);
			}
		});

		// The extension took its proxy off by itself, so this is the one place that
		// says so: after what UR Pro gives, and still before the price and the button.
		it("the proxy came off: the offer first, then plainly that URnetwork is off, then the button", () => {
			hosted.view = { ...proRequired, ended: true };
			const html = render();
			expect(html).toContain('data-pro-required-ended="true"');
			expect(message("extension_traffic_direct_now")).toBe(
				"URnetwork is off in this browser right now, so sites see your own IP address.",
			);
			const order = [
				message("extension_pro_required"),
				message("pro_benefits_with_extension"),
				message("extension_traffic_direct_now"),
				'data-testid="pro-step-terms"',
				GET_UR_PRO,
			].map((text) => html.indexOf(text));
			expect(Math.min(...order)).toBeGreaterThan(0);
			expect(order).toEqual([...order].sort((a, b) => a - b));
			// an offer: no error's color, and no word of a refusal or a limit
			expect(html).not.toContain("--ur-color-coral");
			expect(html).not.toMatch(/error|limit reached|part of Pro/i);
		});

		it("the plan could not be read since: Not now leads on to Connect", () => {
			hosted.view = { ...proRequired, step: { ...proRequired.step, canSkip: true } };
			expect(links(render())).toContain(message("not_now"));
		});

		it("the grace: until when it works, the same offer, and Not now", () => {
			hosted.view = grace;
			const html = render();
			expect(html).toContain(STEP);
			expect(html).toMatch(/Your browser extension works until [^<]*2030[^<]*\. Keep it with UR Pro\./);
			expect(buttons(html)).toEqual([GET_UR_PRO]);
			expect(links(html)).toContain(message("not_now"));
			// it still works: the free app is no way out of anything
			expect(html).not.toContain('data-testid="pro-step-free-app"');
		});

		it("while a purchase is waited for nothing sells, and I haven't paid is there: paying, checking, unconfirmed", () => {
			const waiting = (step: "paying" | "checking" | "unconfirmed") => ({
				...proRequired,
				step: { ...NO_PRO_STEP, step, asksNotPaid: true, askAgainMillis: 1000 },
			});
			for (const [step, words, main] of [
				["paying", "extension_pro_finish_on_site", ["Continue"]],
				["checking", "payment_confirmation_processing", []],
				["unconfirmed", "purchase_confirmation_timeout", ["Continue"]],
			] as const) {
				hosted.view = waiting(step);
				const html = render();
				expect(html, step).toContain(`data-pro-step="${step}"`);
				expect(html, step).toContain(message(words));
				expect(buttons(html), step).toEqual(main);
				expect(links(html), step).toContain(message("extension_payment_not_made"));
				for (const key of ["become_supporter", "get_pro", "start_free_trial"]) {
					expect(html, step).not.toContain(message(key));
				}
				expect(html, step).not.toContain('data-testid="pro-step-terms"');
			}
		});

		it("while the proxy is set the popup shows that and Disconnect, and the notice's Get Pro opens the step", () => {
			for (const view of [proRequired, grace]) {
				hosted.view = view;
				hosted.opened = false;
				for (const status of ["connected", "waiting"] as const) {
					connection.status = status;
					const html = render();
					expect(html, status).not.toContain(STEP);
					expect(buttons(html), status).toContain("Disconnect");
				}
				hosted.opened = true;
				expect(render()).toContain(STEP);
			}
		});

		it("the grace waits until the background said how the proxy stands", () => {
			hosted.view = grace;
			connection.status = "loading";
			expect(render()).not.toContain(STEP);
		});

		it("a network that just signed in: neither Connect nor the step until the first word", () => {
			hosted.settling = true;
			const html = render();
			expect(html).toContain('data-testid="connection-loading"');
			expect(buttons(html)).not.toContain("Connect");
			// a browser that is connected is not kept from its Disconnect
			connection.status = "connected";
			expect(buttons(render())).toContain("Disconnect");
		});

		it("in the browser's language", () => {
			mock.setLocale("de");
			hosted.view = { ...proRequired, ended: true, offer: welcomeOffer(end) };
			const html = render();
			expect(html).toContain(message("offer_percent_off_first_year", "de").replace("{percent}", "25"));
			for (const key of [
				"become_supporter",
				"extension_pro_required",
				"extension_traffic_direct_now",
				"pro_benefits_with_extension",
				"welcome_offer_eyebrow",
				"switch_account",
				"sign_out",
				"site_connect_free_app_title",
			]) {
				expect(html, key).toContain(message(key, "de"));
			}
			expect(html).not.toContain(message("extension_pro_required"));
			expect(html).not.toMatch(/\{\w+\}/);
		});

		describe("after Not now, the small notice", () => {
			const skipped = { ...grace, step: NO_PRO_STEP };

			it("the date and Get Pro, and Connect as ever", () => {
				hosted.view = skipped;
				const html = render();
				expect(html).toContain(NOTICE);
				expect(html).toMatch(/Your browser extension works until [^<]*2030[^<]*\. Keep it with UR Pro\./);
				expect(html).toContain('data-testid="hosted-proxies-get-pro"');
				expect(html).toContain('data-close-banner="hostedProxiesGrace"');
				expect(buttons(html)).toContain("Connect");
				expect(statusLine(html)).toBe("Disconnected");
			});

			it("connected, connecting and after a failed connect too, each as it was", () => {
				hosted.view = skipped;
				for (const [status, button] of [
					["connected", "Disconnect"],
					["connecting", "Disconnect"],
					["error", message("retry")],
				] as const) {
					connection.status = status;
					connection.error = status === "error" ? NO_PROVIDERS : null;
					const html = render();
					expect(html, status).toContain(NOTICE);
					expect(html, status).toContain(button);
				}
			});

			it("waits for what needs doing now: out of data, or the device limit", () => {
				hosted.view = skipped;
				connection.status = "client_limit";
				connection.clientLimit = { prompt: "upgrade", held: true };
				expect(render()).not.toContain(NOTICE);
				connection.status = "out_of_balance";
				connection.clientLimit = null;
				connection.outOfBalance = { plan: "free", held: true };
				expect(render()).not.toContain(NOTICE);
			});
		});

		it("nothing kept: no notice and no step", () => {
			const html = render();
			expect(html).not.toContain(NOTICE);
			expect(html).not.toContain(STEP);
			expect(buttons(html)).toContain("Connect");
		});
	});

	it("waiting after a location change failed: the reason, and no claim it is still connected there", () => {
		connection.status = "waiting";
		connection.error = LIMIT;

		const html = render();

		expect(html).toContain(LIMIT);
		expect(html).toContain(message("extension_waiting_for_provider_held"));
		expect(html).not.toContain(message("extension_location_unchanged"));
		expect(buttons(html)).toContain("Disconnect");
	});

	// Signed in, and the browser restarted since: the network token is gone.
	describe("no token at hand", () => {
		beforeEach(() => {
			signIn.tokenHeld = false;
		});

		it("asks for nothing while the connection needs none", () => {
			for (const status of ["idle", "connecting", "connected"] as const) {
				connection.status = status;
				const html = render();
				expect(html, status).not.toContain('data-testid="sign-in-again"');
				// the menu has the way to sign in
				expect(html, status).toContain(`>${message("sign_in")}<`);
			}
		});

		it("a connect that needs the account: sign in again, not Retry", () => {
			connection.status = "error";
			connection.error = message("api_error_sign_in_again");
			connection.signInRequired = true;

			const html = render();

			expect(count(html, "Sign in again, then try once more.")).toBe(1);
			expect(buttons(html)).toContain("Sign in");
			expect(buttons(html)).toContain("Connect");
			expect(buttons(html)).not.toContain("Retry");
			// nothing is disconnected by it
			expect(html).not.toContain(message("out_of_data_buy_data_disconnect_note"));
		});

		it("a location change that needs it: the browser stays connected where it was", () => {
			connection.status = "connected";
			connection.error = message("api_error_sign_in_again");
			connection.signInRequired = true;

			const html = render();

			expect(count(html, message("api_error_sign_in_again"))).toBe(1);
			expect(html).toContain(message("extension_location_unchanged"));
			expect(buttons(html)).toContain("Sign in");
			expect(buttons(html)).toContain("Disconnect");
		});

		it("waiting for a provider: the data may be out, and Sign in disconnects first", () => {
			connection.status = "waiting";

			const html = render();

			expect(html).toContain("You may be out of data. Sign in again to check.");
			expect(html).toContain("You'll be disconnected so the page can load.");
			expect(count(html, 'data-testid="sign-in-again"')).toBe(1);
			expect(buttons(html)).toEqual(expect.arrayContaining(["Disconnect", "Sign in"]));
		});

		it("signed in again: the ask is gone", () => {
			signIn.tokenHeld = true;
			for (const status of ["error", "waiting"] as const) {
				connection.status = status;
				connection.error = status === "error" ? message("api_error_sign_in_again") : null;
				connection.signInRequired = status === "error";
				const html = render();
				expect(html, status).not.toContain('data-testid="sign-in-again"');
				expect(html, status).not.toContain(`>${message("sign_in")}<`);
			}
		});

		it("in every language of the extension", () => {
			for (const key of ["sign_in", "api_error_sign_in_again", "extension_waiting_sign_in"]) {
				for (const locale of readdirSync("public/_locales")) {
					expect(message(key, locale), `${key} ${locale}`).not.toBe("");
					if (!locale.startsWith("en")) expect(message(key, locale), `${key} ${locale}`).not.toBe(message(key));
				}
			}
		});
	});

	it("connecting: Connecting… and Disconnect, until the connect's first check ends", () => {
		connection.status = "connecting";

		const html = render();

		expect(statusLine(html)).toBe("Connecting…");
		expect(buttons(html)).toContain("Disconnect");
		expect(buttons(html)).not.toContain("Connect");
	});

	it("a refused connect shows the server's reason, with Retry", () => {
		connection.status = "error";
		connection.error = LIMIT;

		const html = render();

		expect(html).toContain(LIMIT);
		expect(buttons(html)).toEqual(expect.arrayContaining(["Connect", "Retry"]));
		expect(statusLine(html)).toBe("Disconnected");
	});

	it("connected says so, with no notice", () => {
		connection.status = "connected";

		const html = render();

		expect(statusLine(html)).toBe("Connected");
		expect(html).not.toContain('data-testid="waiting-for-provider"');
		expect(html).not.toContain("Reconnecting");
		expect(html).not.toContain(message("extension_location_unchanged"));
	});

	// Owner, 2026-12-14 ("go ahead"): while connected the browser's traffic goes
	// through a hosted HTTPS proxy, whose end of the connection runs on our
	// servers, so the status line has the note ur.io gives every hosted proxy:
	// no sealed session, and the app is the most private path.
	it("connected: under the status line, the note that the extension has no sealed session", () => {
		const NO_SEAL = 'data-testid="no-seal-note"';
		expect(message("extension_no_seal")).toBe(
			"The extension has no sealed session: the connection ends on our servers. Where a device can run the URnetwork app, the app is the most private path.",
		);
		connection.status = "connected";

		const html = render();

		expect(count(html, NO_SEAL)).toBe(1);
		const note = html.match(/data-testid="no-seal-note"[^>]*>([^<]*)</)?.[1];
		expect(note).toBe(message("extension_no_seal"));
		expect(html.indexOf(NO_SEAL)).toBeGreaterThan(html.indexOf('data-testid="connection-status"'));

		// translated, in the reader's language
		mock.setLocale("de");
		expect(render()).toContain(message("extension_no_seal", "de"));
		expect(message("extension_no_seal", "de")).not.toBe(message("extension_no_seal"));

		// not while nothing goes through the proxy, nor before the state is read
		for (const status of ["loading", "idle", "connecting", "error"] as ConnectionStatus[]) {
			connection.status = status;
			expect(count(render(), NO_SEAL), status).toBe(0);
		}
	});

	it("a location change that failed with the previous proxy still set: Connected, the reason, Disconnect", () => {
		connection.status = "connected";
		connection.error = NO_PROVIDERS;

		const html = render();

		expect(buttons(html)).toContain("Disconnect");
		expect(buttons(html)).not.toContain("Connect");
		expect(html).toContain(NO_PROVIDERS);
		expect(html).toContain("The browser is still connected at the previous location.");
		expect(statusLine(html)).toBe("Connected");
	});

	it("before the stored setting is read, the location sync toggle shows no state", () => {
		const html = render();

		const tag = toggle(html, message("sync_device_location_with_provider"));
		expect(tag).toContain('aria-busy="true"');
		expect(tag).toContain("disabled");
		expect(tag).not.toContain("aria-checked");
		// neither the on track nor a thumb
		expect(tag).not.toContain("bg-control-on");
		expect(html).not.toContain("bg-switch-thumb");
	});

	it("has no kill switch (owner, 2026-12-16), in any state", () => {
		for (const status of ["loading", "idle", "connecting", "connected", "waiting", "out_of_balance", "error"] as ConnectionStatus[]) {
			connection.status = status;
			const html = render();
			expect(html, status).not.toContain('aria-label="Kill switch"');
			expect(html, status).not.toContain(">Kill switch<");
		}
	});

	it("before the background answers: neither Connect nor Disconnect, and no status", () => {
		connection.status = "loading";

		const html = render();

		expect(html).toContain('data-testid="connection-loading"');
		expect(buttons(html).filter((text) => text === "Connect" || text === "Disconnect")).toEqual([]);
		expect(statusLine(html).trim()).toBe("");
		expect(html).not.toContain("Disconnected");
	});

	describe("out of data", () => {
		beforeEach(() => {
			// 18:47:30 UTC: the free refresh is 5 h 13 min away
			vi.useFakeTimers({ now: Date.parse("2026-11-11T18:47:30Z"), toFake: ["Date"] });
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it("the free plan: Pro first, when free data refreshes, and Disconnect; never Buy data", () => {
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "free", held: true };

			const html = render();

			// the alert's own title, never "Insufficient balance" (SPEC.md P17)
			expect(statusLine(html)).toBe("You've used today's free data");
			expect(html).not.toContain("Insufficient balance");
			expect(html).toContain("You've used today's free data");
			expect(html).toContain(message("out_of_data_free_body"));
			expect(message("out_of_data_free_body")).toContain("10 TiB");
			expect(html).toContain("Free data refreshes in 5h 13m.");
			expect(html).toContain("Pages won't load in this browser until data is available or you disconnect.");
			expect(html).toContain("To upgrade, press Disconnect first. Payment can't get through until you do.");
			// the offer not read yet: Get Pro
			expect(html).toContain('data-out-of-data-offer="unread"');
			expect(link(html, "Get Pro")).toBe("https://ur.io/app/offer?entry=out_of_data");
			// free accounts are not shown data packs
			expect(link(html, "Buy data")).toBeUndefined();
			expect(html).not.toContain("https://ur.io/buy-data");
			expect(buttons(html)).toContain("Disconnect");
			expect(buttons(html)).not.toContain("Connect");
		});

		it("the free plan with the welcome offer: the offer by name, to ur.io's Get Pro", () => {
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "free", held: true };
			dataPlan.offer = { kind: "welcome", percentOff: 25 };

			const html = render();

			expect(html).toContain('data-out-of-data-offer="welcome"');
			expect(html).toContain(message("welcome_offer_eyebrow"));
			expect(link(html, "Start free trial with 25% off your first year")).toBe("https://ur.io/app/offer?entry=out_of_data");
			expect(html).not.toContain("https://ur.io/buy-data");
		});

		it("the free plan with no offer to show: the regular trial, to ur.io's Get Pro", () => {
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "free", held: true };
			dataPlan.offer = { kind: "trial" };

			const html = render();

			expect(html).toContain('data-out-of-data-offer="trial"');
			expect(html).not.toContain(message("welcome_offer_eyebrow"));
			expect(link(html, message("start_free_trial"))).toBe("https://ur.io/app/offer?entry=out_of_data");
			expect(html).not.toContain("https://ur.io/buy-data");
		});

		it("the free plan without a free trial: Get Pro, with no word of a trial", () => {
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "free", held: true };
			dataPlan.offer = { kind: "pro" };

			const html = render();

			expect(html).toContain('data-out-of-data-offer="pro"');
			expect(link(html, "Get Pro")).toBe("https://ur.io/app/offer?entry=out_of_data");
			expect(html).not.toContain(message("welcome_offer_eyebrow"));
			expect(html).not.toContain(message("start_free_trial"));
		});

		it("Pro at its data: a data pack, Buy data, never Get Pro", () => {
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "pro", held: true };
			// a Pro account is never offered Pro
			dataPlan.offer = { kind: "welcome", percentOff: 25 };

			const html = render();

			expect(statusLine(html)).toBe("Data limit reached");
			// no title or button says "Insufficient balance"; the action is Buy data (SPEC.md P17)
			expect(html).not.toContain("Insufficient balance");
			expect(html).toContain(message("out_of_data_pro_body"));
			expect(html).toContain("Pages won't load in this browser until data is available or you disconnect.");
			expect(link(html, "Buy data")).toBe("https://ur.io/buy-data");
			expect(link(html, "Get Pro")).toBeUndefined();
			expect(html).not.toContain("https://ur.io/app/offer");
			expect(html).not.toContain(message("welcome_offer_eyebrow"));
		});

		// owner, 2026-12-15 (SPEC.md "D3 addendum"): ur.io cannot load through
		// the held proxy, so Buy data disconnects first, then opens it
		// (openBuyDataAfterDisconnect, tests/out-of-data-offer.test.ts)
		it("Pro at its data with the proxy holding the traffic: Buy data disconnects first, and says nothing of pressing Disconnect", () => {
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "pro", held: true };

			const html = render();

			expect(html).toMatch(/<a[^>]*href="https:\/\/ur.io\/buy-data"[^>]*data-disconnects-first="true"[^>]*>Buy data<\/a>/);
			expect(html).not.toContain(message("extension_data_limit_disconnect_first"));
			expect(buttons(html)).toContain("Disconnect");
			// the note is said at the tap (SPEC.md P4; openBuyDataAfterDisconnect's
			// `noted`, tests/out-of-data-offer.test.ts), not before it
			expect(html).not.toContain('data-testid="buy-data-disconnect-note"');
			expect(html).not.toContain(message("out_of_data_buy_data_disconnect_note"));
		});

		it("Pro after the user disconnected: Buy data opens ur.io directly", () => {
			connection.status = "idle";
			connection.outOfBalance = { plan: "pro", held: false };

			const html = render();

			expect(link(html, "Buy data")).toBe("https://ur.io/buy-data");
			expect(html).not.toContain("data-disconnects-first");
			expect(html).not.toContain("Pages won't load");
			expect(html).not.toContain(message("extension_data_limit_disconnect_first"));
		});

		it("after the user disconnected: the links stay, and Connect", () => {
			connection.status = "idle";
			connection.outOfBalance = { plan: "free", held: false };

			const html = render();

			expect(statusLine(html)).toBe("Disconnected");
			expect(link(html, "Get Pro")).toBe("https://ur.io/app/offer?entry=out_of_data");
			expect(html).not.toContain("press Disconnect first");
			expect(html).not.toContain("Pages won't load");
			expect(buttons(html)).toContain("Connect");
		});
	});

	describe("Turn on alerts", () => {
		it("not granted: offered under the settings toggles, with what it is for", () => {
			alerts.permission = "not_granted";
			connection.status = "connected";

			const html = render();

			expect(count(html, TURN_ON_ALERTS)).toBe(1);
			expect(count(html, TURN_ON_ALERTS_ROW)).toBe(1);
			expect(html).toContain(">Turn on alerts</button>");
			expect(html).toContain("Get a notification when your data runs out.");
			// below the toggles
			expect(html.indexOf(TURN_ON_ALERTS_ROW)).toBeGreaterThan(html.indexOf(`aria-label="${message("sync_device_location_with_provider")}"`));
		});

		it("granted, not read yet, or a browser that cannot be asked: not offered", () => {
			connection.status = "connected";
			for (const permission of ["granted", "unread", "unavailable"] as const) {
				alerts.permission = permission;

				const html = render();

				expect(count(html, TURN_ON_ALERTS), permission).toBe(0);
				expect(html, permission).not.toContain("Get a notification when your data runs out.");
			}
		});

		it("out of data and not granted: in the alert beside its links, and only there", () => {
			alerts.permission = "not_granted";
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "free", held: true };

			const html = render();

			expect(count(html, TURN_ON_ALERTS)).toBe(1);
			expect(count(html, TURN_ON_ALERTS_ROW)).toBe(0);
			const notice = html.indexOf('data-testid="out-of-data-notice"');
			const getPro = html.indexOf('href="https://ur.io/app/offer?entry=out_of_data"');
			expect(notice).toBeGreaterThanOrEqual(0);
			expect(getPro).toBeGreaterThan(notice);
			expect(html.indexOf(TURN_ON_ALERTS)).toBeGreaterThan(getPro);
			expect(html.indexOf(TURN_ON_ALERTS)).toBeLessThan(html.indexOf(`aria-label="${message("sync_device_location_with_provider")}"`));
		});

		it("out of data and granted: the alert as it was", () => {
			alerts.permission = "granted";
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "pro", held: true };

			const html = render();

			expect(count(html, TURN_ON_ALERTS)).toBe(0);
			expect(link(html, "Buy data")).toBe("https://ur.io/buy-data");
		});

		it("in the browser's language", () => {
			mock.setLocale("de");
			alerts.permission = "not_granted";
			connection.status = "idle";

			const html = render();

			expect(html).toContain(`>${message("extension_turn_on_alerts", "de")}</button>`);
			expect(html).toContain(message("extension_out_of_data_alerts_note", "de"));
			expect(html).not.toContain("Turn on alerts");
		});
	});

	describe("data and plan alerts", () => {
		const LOW_DATA = 'data-testid="data-low-banner"';
		const PRO_ENDING = 'data-testid="pro-ending-banner"';
		const SWITCH_ROW = 'data-testid="data-plan-alerts-row"';

		beforeEach(() => {
			vi.useFakeTimers({ now: Date.parse("2026-12-15T18:47:30Z"), toFake: ["Date"] });
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it("low data: most of today's free data is used, what is left, and Get Pro", () => {
			connection.status = "connected";
			dataPlan.alerts = { lowData: { remainingByteCount: 300 * 1024 * 1024 }, proEnding: null };

			const html = render();

			expect(count(html, LOW_DATA)).toBe(1);
			expect(html).toContain(message("data_low_title"));
			expect(html).toContain("300 MiB");
			expect(html).toContain("5h 13m");
			expect(html).not.toMatch(/\{(remaining|time)\}/);
			expect(link(html, "Get Pro")).toBe("https://ur.io/app/offer?entry=out_of_data");
			expect(html).not.toContain("https://ur.io/buy-data");
			// a close for the rest of the UTC day (SPEC.md P10)
			expect(html).toMatch(/<button[^>]*aria-label="Close"[^>]*data-close-banner="lowData"/);
		});

		it("low data says nothing once the data is out: the out-of-data alert does", () => {
			connection.status = "out_of_balance";
			connection.outOfBalance = { plan: "free", held: true };
			dataPlan.alerts = { lowData: { remainingByteCount: 300 * 1024 * 1024 }, proEnding: null };

			expect(count(render(), LOW_DATA)).toBe(0);
		});

		it("Pro ending: the end date, that it doesn't renew, and Renew", () => {
			connection.status = "connected";
			const endTime = Date.parse("2026-12-29T12:00:00Z");
			dataPlan.alerts = { lowData: null, proEnding: { endTime, renew: "upgrade" } };

			const html = render();

			expect(count(html, PRO_ENDING)).toBe(1);
			// the medium date style (SPEC.md P16)
			expect(html).toContain("Dec 29, 2026");
			expect(html).not.toContain("{date}");
			expect(html).toContain(message("pro_ending_body"));
			// a gift, manual, crypto or gamma year renews through Get Pro (SPEC.md P9)
			expect(link(html, message("crypto_term_renew"))).toBe("https://ur.io/app/offer?entry=get_pro");
			expect(html).toMatch(/<button[^>]*aria-label="Close"[^>]*data-close-banner="proEnding"/);
		});

		it("Pro ending on a store subscription with auto-renew off: Renew opens Manage subscription (SPEC.md P9)", () => {
			connection.status = "connected";
			dataPlan.alerts = { lowData: null, proEnding: { endTime: Date.parse("2026-12-29T12:00:00Z"), renew: "manage" } };

			expect(link(render(), message("crypto_term_renew"))).toBe("https://ur.io/app/subscription");
		});

		it("no banners when there is nothing to say", () => {
			connection.status = "connected";

			const html = render();

			expect(count(html, LOW_DATA)).toBe(0);
			expect(count(html, PRO_ENDING)).toBe(0);
		});

		it("the switch: Data and plan alerts, with what it does, wherever the browser can notify", () => {
			connection.status = "connected";
			dataPlan.setting = true;
			for (const permission of ["granted", "not_granted", "unread"] as const) {
				alerts.permission = permission;

				const html = render();

				expect(count(html, SWITCH_ROW), permission).toBe(1);
				expect(html).toContain(message("settings_data_plan_alerts_description"));
				const tag = toggle(html, message("settings_data_plan_alerts"));
				expect(tag).toContain('aria-checked="true"');
			}

			// a browser that cannot show the extension's notifications has no switch
			alerts.permission = "unavailable";
			expect(count(render(), SWITCH_ROW)).toBe(0);
		});

		it("the switch before it is read shows no state, and off shows off", () => {
			alerts.permission = "granted";
			const unread = toggle(render(), message("settings_data_plan_alerts"));
			expect(unread).toContain('aria-busy="true"');
			expect(unread).not.toContain("aria-checked");

			dataPlan.setting = false;
			expect(toggle(render(), message("settings_data_plan_alerts"))).toContain('aria-checked="false"');
		});

		it("in the browser's language", () => {
			mock.setLocale("de");
			alerts.permission = "granted";
			connection.status = "connected";
			dataPlan.alerts = {
				lowData: { remainingByteCount: 300 * 1024 * 1024 },
				proEnding: { endTime: Date.parse("2026-12-29T12:00:00Z"), renew: "upgrade" },
			};

			const html = render();

			for (const key of ["data_low_title", "pro_ending_body", "settings_data_plan_alerts"]) {
				expect(html, key).toContain(message(key, "de"));
				expect(message(key, "de"), key).not.toBe(message(key));
			}
			expect(html).toContain("29.12.2026");
			expect(html).toContain(`aria-label="${message("close", "de")}"`);
		});
	});

	describe("another extension, or policy, holds the proxy setting", () => {
		it("another extension: says so, with Disconnect for the extension's own value under it", () => {
			connection.status = "blocked";
			connection.blocked = { control: "other_extension", intent: true };

			const html = render();

			expect(statusLine(html)).toBe("Another extension controls the proxy");
			expect(html).toContain(message("extension_proxy_other_extension"));
			expect(buttons(html)).toContain("Disconnect");
			expect(statusLine(html)).not.toBe("Connected");
		});

		it("with nothing of the extension's under it: Connect, which says why if it still holds", () => {
			connection.status = "blocked";
			connection.blocked = { control: "other_extension", intent: false };

			expect(buttons(render())).toContain("Connect");
		});

		it("policy", () => {
			connection.status = "blocked";
			connection.blocked = { control: "policy", intent: false };

			const html = render();

			expect(statusLine(html)).toBe("Proxy managed by policy");
			expect(html).toContain(message("extension_proxy_policy"));
		});
	});

	describe("WebRTC while connected", () => {
		it("another extension keeps the WebRTC setting: says that sites can still see the real IP address, and what to do", () => {
			connection.status = "connected";
			webRtc.protection = "other_extension";

			const html = render();

			expect(html).toContain('data-testid="webrtc-not-held"');
			expect(html).toContain(message("extension_webrtc_other_extension"));
			expect(html).not.toContain(message("extension_webrtc_not_limited"));
			expect(statusLine(html)).toBe("Connected");
		});

		for (const protection of ["policy", "unavailable"] as const) {
			it(`${protection}: says that the extension can't limit WebRTC in this browser`, () => {
				connection.status = "connected";
				webRtc.protection = protection;

				const html = render();

				expect(html).toContain(message("extension_webrtc_not_limited"));
				expect(html).not.toContain(message("extension_webrtc_other_extension"));
			});
		}

		it("held to the proxy, or not read yet: says nothing", () => {
			connection.status = "connected";
			for (const protection of ["protected", null] as const) {
				webRtc.protection = protection;
				expect(render(), String(protection)).not.toContain('data-testid="webrtc-not-held"');
			}
		});

		it("asked while the proxy is set (connected, waiting, out of data), and not otherwise", () => {
			for (const [status, connected] of [
				["connected", true],
				["waiting", true],
				["out_of_balance", true],
				["client_limit", true],
				["idle", false],
				["connecting", false],
				["blocked", false],
				["error", false],
				["loading", false],
			] as const) {
				connection.status = status;
				connection.outOfBalance = status === "out_of_balance" ? { plan: "free", held: true } : null;
				connection.clientLimit = status === "client_limit" ? { prompt: "upgrade", held: true } : null;
				webRtc.protection = "other_extension";

				const html = render();

				expect(webRtc.connected, status).toBe(connected);
				expect(html.includes('data-testid="webrtc-not-held"'), status).toBe(connected);
			}
		});

		it("in the browser's language", () => {
			mock.setLocale("de");
			connection.status = "connected";
			webRtc.protection = "other_extension";

			const html = render();

			expect(html).toContain(message("extension_webrtc_other_extension", "de"));
			expect(html).not.toContain(message("extension_webrtc_other_extension"));
		});
	});

	it("speaks the browser's language: German, with no English status or message left", () => {
		mock.setLocale("de");
		const german = (key: string) => message(key, "de");
		const english = [
			"Finding providers…",
			"Pages won't load in this browser until a provider answers or you disconnect.",
			"Logout",
			"Search countries, cities, regions...",
		];

		connection.status = "waiting";
		const waiting = render();
		for (const text of english) expect(waiting).not.toContain(text);
		expect(waiting).toContain(german("extension_waiting_for_provider_held"));
		expect(waiting).toContain(german("sign_out"));
		expect(statusLine(waiting)).toBe(german("conn_finding_providers"));

		for (const [status, key] of [
			["connected", "connected"],
			["idle", "disconnected"],
			["connecting", "site_app_connecting"],
		] as const) {
			connection.status = status;
			expect(statusLine(render())).toBe(german(key));
		}
	});
});
