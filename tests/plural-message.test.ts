// getPluralMessage (src/utils/i18n.ts) over the generated catalogs
// (public/_locales, scripts/build-locales.js). chrome.i18n holds one text a
// key, so a plural's forms are keys of their own beside it.
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { catalog, installChromeMock, message, type ChromeMock } from "./chrome-mock";
import { getPluralMessage } from "../src/utils/i18n";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCALES = readdirSync(path.join(ROOT, "public/_locales"));
const KEY = "plan_terms_yearly";

describe("getPluralMessage", () => {
	let mock: ChromeMock;

	beforeEach(() => {
		mock = installChromeMock();
	});

	it("every catalog names a language the plural rules know", () => {
		for (const locale of LOCALES) {
			const language = catalog(locale).catalog_language?.message ?? "";
			expect(Intl.PluralRules.supportedLocalesOf([language]), locale).toHaveLength(1);
			// "pt_BR" holds "pt-BR"; the two Chinese folders are named for a region
			expect(language.slice(0, 2), locale).toBe(locale.slice(0, 2));
		}
	});

	it("gives a text for every count in every catalog, and the form of its category where there is one", () => {
		for (const locale of LOCALES) {
			mock.setLocale(locale);
			const rules = new Intl.PluralRules(message("catalog_language", locale));
			for (let count = 0; count <= 120; count++) {
				const form = message(`${KEY}_${rules.select(count)}`, locale);
				expect(getPluralMessage(KEY, count), `${locale} ${count}`).toBe(form || message(KEY, locale));
			}
			expect(message(KEY, locale), locale).not.toBe("");
		}
	});

	it("a language without a catalog reads English by the English rule", () => {
		// Chrome in Belarusian: 21 has the form of 1 there, and the text is English
		vi.stubGlobal("chrome", {
			i18n: { getMessage: (key: string) => message(key, "en"), getUILanguage: () => "be" },
		});
		expect(new Intl.PluralRules("be").select(21)).toBe("one");
		expect(getPluralMessage(KEY, 21)).toBe(message(KEY));
		expect(getPluralMessage(KEY, 1)).toBe(message(`${KEY}_one`));
	});

	it("a text that is no plural is itself at every count", () => {
		for (const count of [0, 1, 2, 14]) {
			expect(getPluralMessage("get_pro", count)).toBe(message("get_pro"));
		}
	});
});
