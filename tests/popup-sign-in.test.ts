// Which screen the popup shows (src/popup/components/AppRoutes.tsx): the
// sign-in screen signed out; the connect screen signed in, also when the
// browser restarted since and no token is at hand, since the hosted proxy goes
// on working; and the sign-in screen again, with a way back, when the person
// asks for it, until they signed in.
import { beforeEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { installChromeMock, message, type ChromeMock } from "./chrome-mock";
import type { SignIn } from "../src/utils/use-sign-in";
import { makeJwt, NETWORK_ID } from "./bridge/harness";
import { readSignIn } from "../src/utils/network-credential";

const signIn: { now: SignIn } = { now: { signedIn: null, tokenHeld: true } };
vi.mock("@/utils/use-sign-in", () => ({ useSignIn: () => signIn.now }));
vi.mock("../src/popup/components/ConnectScreen", () => ({ ConnectScreen: () => "the connect screen" }));

const { AppRoutes } = await import("../src/popup/components/AppRoutes");

let mock: ChromeMock;

beforeEach(() => {
	mock = installChromeMock();
});

function render(now: SignIn, path = "/"): string {
	signIn.now = now;
	return renderToString(createElement(MemoryRouter, { initialEntries: [path] }, createElement(AppRoutes)));
}

const SIGN_IN = message("stay_completely_private_and_anonymous");
const CONNECT = "the connect screen";

it("shows neither screen until the sign-in is read", () => {
	const html = render({ signedIn: null, tokenHeld: true });
	expect(html).not.toContain(SIGN_IN);
	expect(html).not.toContain(CONNECT);
});

it("signed out: the sign-in screen, with no way back", () => {
	const html = render({ signedIn: false, tokenHeld: false });
	expect(html).toContain(SIGN_IN);
	expect(html).not.toContain("<ur-back-button");
});

it("signed in, with or without the token at hand: the connect screen", () => {
	for (const tokenHeld of [true, false]) {
		expect(render({ signedIn: true, tokenHeld })).toContain(CONNECT);
	}
});

it("signing in again: the sign-in screen with a way back, until the token is at hand", () => {
	const html = render({ signedIn: true, tokenHeld: false }, "/sign-in");
	expect(html).toContain(SIGN_IN);
	expect(html).toContain("<ur-back-button");
	expect(render({ signedIn: true, tokenHeld: true }, "/sign-in")).not.toContain(SIGN_IN);
});

it("reads who is signed in and whether the token is at hand", async () => {
	expect(await readSignIn()).toEqual({ signedIn: false, tokenHeld: false });
	mock.seedSignIn(makeJwt({ network_id: NETWORK_ID }));
	expect(await readSignIn()).toEqual({ signedIn: true, tokenHeld: true });
	mock.restartBrowser();
	expect(await readSignIn()).toEqual({ signedIn: true, tokenHeld: false });
});
