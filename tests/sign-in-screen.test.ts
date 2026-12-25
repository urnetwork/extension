// The popup signed out (popup/components/AuthInitial.tsx), rendered to html with
// react-dom/server. Its words come from the extension's generated catalogs
// (public/_locales, through the chrome mock's i18n). Until 2026-12-22 the line
// under the title ("with URnetwork") and the word between the two ways to sign
// in ("or") were English in every language, and until 2026-12-23 so was the
// sign-in button, "Login with SSO".
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { createElement, type ComponentProps, type FC, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import type SignInButtonType from "../src/popup/components/SignInButton";
import { installChromeMock, message, type ChromeMock } from "./chrome-mock";

type ButtonProps = ComponentProps<typeof SignInButtonType>;

vi.mock("@urnetwork/sdk/react", () => ({ useAuth: () => ({ setAuth: async () => {} }) }));

// the real button, and what the screen gives it
let given: ButtonProps | undefined;
vi.mock("../src/popup/components/SignInButton", async (original) => {
	const { default: Button } = await original<{ default: FC<ButtonProps> }>();
	return {
		default: (props: ButtonProps) => {
			given = props;
			return createElement(Button, props);
		},
	};
});

let AuthInitial: FC;
let SignInButton: FC<ButtonProps>;
let mock: ChromeMock;

beforeAll(async () => {
	installChromeMock();
	({ default: AuthInitial } = await import("../src/popup/components/AuthInitial"));
	({ default: SignInButton } = await vi.importActual<{ default: FC<ButtonProps> }>(
		"../src/popup/components/SignInButton",
	));
});

beforeEach(() => {
	mock = installChromeMock();
	given = undefined;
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

// The official button's markup: its opening tag, and what it draws in order,
// the logo as {logo} and the ring of a running sign-in as {ring}.
function signInButton(busy = false): { tag: string; drawn: string[] } {
	const html = renderToString(createElement(SignInButton, { onClick: () => {}, busy }));
	const [, tag, inside] = /^(<button[^>]*>)(.*)<\/button>$/s.exec(html)!;
	const drawn = inside
		.replace(/<svg[^>]*aria-hidden="true"[^>]*>(<path[^>]*><\/path>)+<\/svg>/, "|{logo}|")
		.replace('<span class="ur-signin-ring"></span>', "|{ring}|")
		.replace(/<\/?span[^>]*>/g, "|")
		.split("|")
		.filter((part) => part !== "");
	return { tag, drawn };
}

describe('the official "Sign in with URnetwork" button', () => {
	it("reads as approved, the logo in the name's place", () => {
		const approved: Record<string, string[]> = {
			en: ["Sign in with", "{logo}"],
			de: ["Mit", "{logo}", "anmelden"],
			es: ["Iniciar sesión con", "{logo}"],
			ru: ["Войти через", "{logo}"],
			zh_CN: ["使用", "{logo}", "登录"],
			ar: ["تسجيل الدخول باستخدام", "{logo}"],
		};
		for (const [locale, drawn] of Object.entries(approved)) {
			mock.setLocale(locale);
			expect(signInButton().drawn, locale).toEqual(drawn);
		}
	});

	it("in every language: one logo, translated words around it, and the name for a screen reader only", () => {
		const locales = readdirSync(new URL("../public/_locales", import.meta.url));
		expect(locales.length).toBeGreaterThan(20);
		for (const locale of locales) {
			mock.setLocale(locale);
			const text = message("sign_in_with_urnetwork", locale);
			const { tag, drawn } = signInButton();
			expect(drawn.join("").replace(/\s/g, ""), locale).toBe(text.replace(/\s/g, ""));
			expect(drawn.filter((part) => part === "{logo}"), locale).toHaveLength(1);
			expect(drawn.join(" "), locale).not.toMatch(/URnetwork/i);
			expect(tag, locale).toContain(`aria-label="${text.replace("{logo}", "URnetwork")}"`);
			if (locale !== "en") expect(text, locale).not.toBe(message("sign_in_with_urnetwork", "en"));
		}
	});

	it("takes its direction from its words: the popup itself is left to right in every language", () => {
		expect(signInButton().tag).toContain('dir="auto"');
	});

	it("while the sign-in runs: the same words with a ring beside them, and no second press", () => {
		const idle = signInButton();
		const working = signInButton(true);
		expect(idle.tag).toContain('aria-busy="false" aria-disabled="false"');
		expect(working.tag).toContain('aria-busy="true" aria-disabled="true"');
		expect(working.drawn).toEqual([...idle.drawn, "{ring}"]);

		const onClick = () => {};
		const pressed = (busy: boolean) => (SignInButton({ onClick, busy }) as ReactElement<ButtonProps>).props.onClick;
		expect(pressed(false)).toBe(onClick);
		expect(pressed(true)).toBeUndefined();
	});

	it("is the sign-in screen's button, and starts the same sign-in as before", () => {
		// the mock answers nothing, which the screen logs as a failed sign-in
		vi.spyOn(console, "error").mockImplementation(() => {});
		const html = renderToString(createElement(AuthInitial));
		expect(html).toContain('aria-label="Sign in with URnetwork"');
		expect(html).not.toContain("SSO");
		expect(given?.busy).toBe(false);
		given!.onClick();
		expect(mock.runtimeMessages).toEqual([{ type: "START_SSO" }]);
	});
});
