// The mark in a login field and the panel that it opens, drawn over the page. Both
// stand in a closed shadow root, so the page's scripts and styles don't reach them: the
// page can't make them invisible under something else to press, and only a press that the
// browser itself reports counts. A secret takes the person's unlock besides, whose prompt
// names the site.

const STYLE = `
:host { all: initial !important; display: block !important; position: fixed !important; inset: 0 auto auto 0 !important;
	width: 0 !important; height: 0 !important; overflow: visible !important; }
* { box-sizing: border-box; font: 13px/1.4 system-ui, sans-serif; }
button { cursor: pointer; border: 0; background: none; color: inherit; text-align: start; }
button:focus-visible { outline: 2px solid #4a9eff; outline-offset: -2px; }
.mark { position: fixed; width: 22px; height: 22px; padding: 3px; border-radius: 6px; background: #fff; box-shadow: 0 0 0 1px #0002; }
.mark:hover { box-shadow: 0 0 0 1px #0006; }
.mark img { display: block; width: 16px; height: 16px; }
.panel { position: fixed; width: 288px; max-width: calc(100vw - 16px); max-height: min(360px, calc(100vh - 16px)); overflow: auto;
	padding: 6px; border-radius: 12px; background: #fff; color: #18181b; box-shadow: 0 8px 30px #0004, 0 0 0 1px #0002; }
.title { padding: 6px 8px; font-weight: 600; overflow-wrap: anywhere; }
.text { padding: 6px 8px; overflow-wrap: anywhere; }
.row { display: block; width: 100%; padding: 8px; border-radius: 8px; overflow-wrap: anywhere; }
.row:hover, .row:focus-visible { background: #0000000d; }
.under { display: block; opacity: .65; font-size: 12px; }
@media (prefers-color-scheme: dark) {
	.panel { background: #1f1f23; color: #f4f4f5; box-shadow: 0 8px 30px #000a, 0 0 0 1px #fff2; }
	.row:hover, .row:focus-visible { background: #ffffff14; }
}`;

export type PanelRow = { text: string; under?: string; press: () => void };

export class BurnerLayer {
	private host = document.createElement("div");
	private root = this.host.attachShadow({ mode: "closed" });
	private markButton: HTMLButtonElement | null = null;
	private panel: HTMLDivElement | null = null;
	private anchor: Element | null = null;
	private before: HTMLElement | null = null;
	private onClose: (() => void) | null = null;

	constructor() {
		const style = document.createElement("style");
		style.textContent = STYLE;
		this.root.append(style);
		window.addEventListener("scroll", this.place, { capture: true, passive: true });
		window.addEventListener("resize", this.place, { passive: true });
		// a press beside the panel closes it
		window.addEventListener(
			"pointerdown",
			(event) => {
				if (event.isTrusted && this.panel && !event.composedPath().includes(this.host)) this.close();
			},
			{ capture: true, passive: true },
		);
	}

	/** Shows the mark at the end of field, named for a screen reader. */
	mark(field: HTMLElement, label: string, press: () => void): void {
		if (this.panel) return;
		this.unmark();
		this.attach(field);
		const button = document.createElement("button");
		button.className = "mark";
		button.type = "button";
		button.setAttribute("aria-label", label);
		button.title = label;
		const image = document.createElement("img");
		image.alt = "";
		image.src = LOGO;
		button.append(image);
		// the field keeps the focus, or its page would think that the person left it
		button.addEventListener("mousedown", (event) => event.preventDefault());
		button.addEventListener("click", (event) => {
			if (event.isTrusted) press();
		});
		this.markButton = button;
		this.root.append(button);
		this.place();
	}

	unmark(): void {
		this.markButton?.remove();
		this.markButton = null;
		this.detachIfEmpty();
	}

	get open(): boolean {
		return this.panel !== null;
	}

	/** Draws the panel under field, or at the page's top where it is null. */
	show(field: HTMLElement | null, title: string, texts: string[], rows: PanelRow[], onClose: () => void): void {
		if (!this.panel) {
			this.before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			this.markButton?.remove();
			this.markButton = null;
			this.attach(field);
			this.panel = document.createElement("div");
			this.panel.className = "panel";
			this.panel.setAttribute("role", "dialog");
			this.panel.addEventListener("keydown", this.key);
			this.root.append(this.panel);
		}
		this.onClose = onClose;
		const panel = this.panel;
		panel.replaceChildren();
		panel.setAttribute("aria-label", title);
		const add = (className: string, text: string) => {
			const line = document.createElement("div");
			line.className = className;
			line.textContent = text;
			panel.append(line);
			return line;
		};
		add("title", title);
		for (const text of texts) add("text", text).setAttribute("role", "status");
		for (const row of rows) {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "row";
			button.textContent = row.text;
			if (row.under) {
				const under = document.createElement("span");
				under.className = "under";
				under.textContent = row.under;
				button.append(under);
			}
			button.addEventListener("click", (event) => {
				if (event.isTrusted) row.press();
			});
			panel.append(button);
		}
		this.place();
		panel.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
	}

	/** Closes the panel, and tells whoever drew it. */
	close(): void {
		const told = this.onClose;
		this.hide();
		told?.();
	}

	/** Closes the panel without telling. */
	hide(): void {
		if (!this.panel) return;
		this.panel.remove();
		this.panel = null;
		this.onClose = null;
		this.detachIfEmpty();
		this.before?.focus({ preventScroll: true });
		this.before = null;
	}

	private key = (event: KeyboardEvent) => {
		// the page has no part in what is typed here
		event.stopPropagation();
		if (!event.isTrusted) return;
		if (event.key === "Escape") {
			event.preventDefault();
			this.close();
			return;
		}
		const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
		if (step === 0 || !this.panel) return;
		event.preventDefault();
		const rows = [...this.panel.querySelectorAll<HTMLButtonElement>("button")];
		const at = rows.indexOf(this.root.activeElement as HTMLButtonElement);
		rows[(at + step + rows.length) % rows.length]?.focus();
	};

	private attach(field: Element | null): void {
		this.anchor = field;
		// the page's dialog that is open on top takes the layer into itself, or it would lie
		// behind it and take no press
		const parent = [...document.querySelectorAll("dialog:modal")].at(-1) ?? document.documentElement;
		if (this.host.parentNode !== parent) parent.append(this.host);
		if (typeof this.host.showPopover === "function") {
			this.host.popover = "manual";
			if (!this.host.matches(":popover-open")) this.host.showPopover();
		}
	}

	private detachIfEmpty(): void {
		if (!this.panel && !this.markButton) this.host.remove();
	}

	private place = () => {
		const box = this.anchor?.getBoundingClientRect();
		if (this.anchor && (!this.anchor.isConnected || !box || box.width === 0)) {
			if (this.markButton) this.unmark();
			if (this.panel) this.close();
			return;
		}
		if (this.markButton && box) {
			const rtl = getComputedStyle(this.anchor as Element).direction === "rtl";
			this.markButton.style.top = `${box.top + (box.height - 22) / 2}px`;
			this.markButton.style.left = `${rtl ? box.left + 6 : box.right - 28}px`;
		}
		if (this.panel) {
			const width = this.panel.offsetWidth;
			const height = this.panel.offsetHeight;
			const left = box ? box.left : window.innerWidth - width - 8;
			const under = box ? box.bottom + 4 : 8;
			const top = box && window.innerHeight < under + height + 8 && height + 8 < box.top ? box.top - height - 4 : under;
			this.panel.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
			this.panel.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
		}
	};
}

// URnetwork's globe, drawn here so that no page can tell the extension by a file that it loads
const LOGO =
	"data:image/svg+xml," +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#1a1a1e"/><path d="M8 1.8c2 1.7 3 3.8 3 6.2s-1 4.5-3 6.2C6 12.500 5 10.400 5 8s1-4.500 3-6.200ZM1.900 8h12.200" fill="none" stroke="#fff" stroke-width="1.200"/></svg>',
	);
