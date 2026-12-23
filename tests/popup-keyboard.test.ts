// The popup by keyboard, and its shown choices (owner, 2026-12-23: the audit of
// the tabs in every app). The location rows and the menu's items (Licenses,
// Sign out) were clickable <div>s: Tab passed them by, and a location could not
// be chosen without a pointer. The settings switches took their focus ring off
// and drew none of their own, the menu button's was black on the dark popup,
// and the chosen license was one step of grey (1.1:1) off the others.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CSSResult, TemplateResult } from "lit";
import { LocationListItem } from "../elements/src/components/location-list-item/location-list-item";
import { MenuButton } from "../elements/src/components/menu/menu-button";
import { MenuItem } from "../elements/src/components/menu/menu-item";

// The html of an element's own template, its values left out.
function markup(element: { render(): unknown }): string {
	return (element.render() as TemplateResult).strings.join("…");
}

function cssText(styles: unknown): string {
	return (styles as CSSResult).cssText;
}

const popup = new URL("../src/popup/components/", import.meta.url);

describe("the popup's rows", () => {
	it("a location is a button, with its focus ring inside the clipped list", () => {
		const html = markup(new LocationListItem());

		expect(html).toContain('<button type="button" class="location-list-item"');
		expect(html).not.toContain("<div");
		expect(cssText(LocationListItem.styles)).toMatch(
			/\.location-list-item:focus-visible \{\s*outline: 2px solid var\(--ur-color-focus, #d6e6f4\);\s*outline-offset: -2px;/,
		);
	});

	it("a menu item is a button, disabled with the item", () => {
		const html = markup(new MenuItem());

		expect(html).toContain('<button type="button" class="menu-item-content" ?disabled=');
		expect(cssText(MenuItem.styles)).toMatch(/\.menu-item-content:focus-visible \{\s*outline: 2px solid/);
	});

	it("the focus color is light: the popup is dark", () => {
		const css = readFileSync(new URL("../elements/src/index.css", import.meta.url), "utf8");

		expect(css).toContain("--ur-color-focus: var(--ur-color-blue-light);");
		expect(cssText(MenuButton.styles)).toContain("outline: 2px solid var(--ur-color-focus, #d6e6f4);");
	});
});

describe("the popup's screens", () => {
	it("no control takes its focus ring off", () => {
		for (const name of readdirSync(popup)) {
			const source = readFileSync(new URL(name, popup), "utf8");
			expect(source, name).not.toMatch(/focus(-visible)?:outline-(none|hidden)/);
		}
	});

	it("a switch draws the ring", () => {
		const source = readFileSync(new URL("ConnectScreen.tsx", popup), "utf8");
		const toggle = source.slice(source.indexOf("const ToggleSwitch"));

		expect(toggle).toContain("focus-visible:outline-2");
		expect(toggle).toContain("focus-visible:outline-[var(--ur-color-focus)]");
	});

	it("the chosen license has a bar at its start, and every row its room", () => {
		const source = readFileSync(new URL("LicensesScreen.tsx", popup), "utf8");

		expect(source).toContain(
			'borderInlineStart: `3px solid ${selected ? "var(--ur-color-blue-light)" : "transparent"}`',
		);
		expect(source).toContain('aria-current={selected ? "true" : undefined}');
	});
});
