// The popup's menu (elements/src/components/menu/menu.ts) closes with a click
// outside and with Escape, and neither does anything else: the click presses
// nothing underneath, and the browser, which closes the popup on an Escape the
// page leaves alone, keeps it open. The real element runs here without a
// document (lit's node build), against the events a document would send it.
import { LitElement } from "lit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Menu, MenuButton } from "@urnetwork/elements/components";

let page: EventTarget;
let menu: Menu;

beforeEach(() => {
	page = new EventTarget();
	vi.stubGlobal("document", page);
	// lit's own part renders, which takes a document
	vi.spyOn(LitElement.prototype, "connectedCallback").mockImplementation(() => {});
	vi.spyOn(LitElement.prototype, "disconnectedCallback").mockImplementation(() => {});
	menu = new Menu();
	menu.connectedCallback();
	menu.open = true;
});

function send(type: string, fields: Record<string, unknown> = {}) {
	const event = Object.assign(new Event(type, { cancelable: true, bubbles: true }), fields);
	const passedOn = vi.spyOn(event, "stopPropagation");
	page.dispatchEvent(event);
	return { taken: event.defaultPrevented, stopped: passedOn.mock.calls.length > 0 };
}

describe("the popup's menu", () => {
	it("closes with a click outside, which presses nothing underneath", () => {
		expect(send("click")).toEqual({ taken: true, stopped: true });
		expect(menu.open).toBe(false);
		// closed, clicks are the page's
		expect(send("click")).toEqual({ taken: false, stopped: false });
	});

	it("leaves a click on its button or an item to them", () => {
		expect(send("click", { composedPath: () => [menu, page] })).toEqual({ taken: false, stopped: false });
		expect(menu.open).toBe(true);
	});

	it("closes with Escape, and the popup stays", () => {
		expect(send("keydown", { key: "Escape" }).taken).toBe(true);
		expect(menu.open).toBe(false);
		// the key is still held: its repeats don't close the popup either
		expect(send("keydown", { key: "Escape", repeat: true }).taken).toBe(true);
		// closed, a new Escape is the browser's: it closes the popup
		expect(send("keydown", { key: "Escape" }).taken).toBe(false);
	});

	it("gives the focus back to its button on Escape in an item, and leaves it elsewhere", () => {
		const inner = { focus: vi.fn() };
		const button = new MenuButton();
		Object.assign(button, { renderRoot: { querySelector: (what: string) => (what === "button" ? inner : null) } });
		const slot = { assignedElements: () => [button] };
		Object.assign(menu, { renderRoot: { querySelector: (what: string) => (what === ".menu-button-slot" ? slot : null) } });
		send("keydown", { key: "Escape", composedPath: () => [page] });
		expect(menu.open).toBe(false);
		expect(inner.focus).not.toHaveBeenCalled();
		menu.open = true;
		send("keydown", { key: "Escape", composedPath: () => [menu, page] });
		expect(menu.open).toBe(false);
		expect(inner.focus).toHaveBeenCalledOnce();
	});

	it("leaves other keys, and an input method's Escape", () => {
		expect(send("keydown", { key: "Enter" }).taken).toBe(false);
		expect(send("keydown", { key: "Escape", isComposing: true }).taken).toBe(false);
		expect(menu.open).toBe(true);
	});

	it("listens no more once it is gone", () => {
		menu.disconnectedCallback();
		expect(send("keydown", { key: "Escape" }).taken).toBe(false);
		expect(menu.open).toBe(true);
	});
});
