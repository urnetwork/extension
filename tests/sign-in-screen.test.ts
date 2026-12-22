// The popup signed out (popup/components/AuthInitial.tsx), rendered to html with
// react-dom/server. Its words come from the extension's generated catalogs
// (public/_locales, through the chrome mock's i18n). Until 2026-12-22 the line
// under the title ("with URnetwork") and the word between the two ways to sign
// in ("or") were English in every language.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type FC } from "react";
import { renderToString } from "react-dom/server";
import { installChromeMock, message, type ChromeMock } from "./chrome-mock";

vi.mock("@urnetwork/sdk/react", () => ({ useAuth: () => ({ setAuth: async () => {} }) }));

let AuthInitial: FC;
let mock: ChromeMock;

beforeAll(async () => {
	installChromeMock();
	({ default: AuthInitial } = await import("../src/popup/components/AuthInitial"));
});

beforeEach(() => {
	mock = installChromeMock();
});

// the text of each element that holds nothing but text
function texts(): string[] {
	return [...renderToString(createElement(AuthInitial)).matchAll(/>([^<>]+)</g)].map((m) =>
		m[1].replace(/&#x27;/g, "'").replace(/&amp;/g, "&").trim(),
	);
}

describe("the sign-in screen", () => {
	it("in English: the line under the title, and the word between the two ways to sign in", () => {
		expect(texts()).toEqual(
			expect.arrayContaining(["Stay completely private and anonymous", "with URnetwork", "or"]),
		);
	});

	it("in the browser's language: both are translated, right after their neighbours", () => {
		for (const locale of ["de", "ar", "ja", "ru", "zh_CN"]) {
			mock.setLocale(locale);
			const shown = texts();
			const title = shown.indexOf(message("stay_completely_private_and_anonymous", locale));
			expect(title, locale).toBeGreaterThanOrEqual(0);
			expect(shown[title + 1], locale).toBe(message("with_urnetwork", locale));
			expect(shown, locale).toContain(message("or", locale));
			expect(shown, locale).not.toContain("with URnetwork");
			expect(shown, locale).not.toContain("or");
		}
	});
});
