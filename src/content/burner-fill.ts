// Burner in the fields of a page: a mark in a login field, and the panel that it opens.
// It runs only while this browser is connected to Burner (burner/scripts.ts), only at
// https, and in a frame only where every frame above it is of the same site.
//
// It asks the app nothing before the person presses the mark, but for a passkey, which
// the page asks for itself. It holds no value longer than it takes to fill it in. The
// page may read what was filled into its own fields, as with everything typed there.

import type { BurnerAnswer, BurnerAsk, BurnerFill, BurnerLogin, BurnerLogins, BurnerPasskey, BurnerPortAnswer } from "../burner/messages";
import { BURNER_PORT } from "../burner/messages";
import { getMessage } from "../utils/i18n";
import { fieldKind, makesAccount, setValue, textOfBase64, type FieldKind } from "./burner-fields";
import { BurnerLayer, type PanelRow } from "./burner-panel";
import { ownTab, PASSKEY_ANSWER_EVENT, PASSKEY_ASK_EVENT, type PasskeyAnswer, type PasskeyAsk } from "./burner-passkey-protocol";

// a message now and then keeps the extension's worker awake while the person unlocks
const PING_MILLIS = 20_000;
const REST_MILLIS = 10_000;
const MAX_FIELDS = 200;

type Pending = { resolve: (answer: BurnerAnswer) => void };

/** The background, over a port that ends with this page. */
class Background {
	private port: chrome.runtime.Port | null = null;
	private pending = new Map<number, Pending>();
	private nextId = 1;
	private timer: ReturnType<typeof setInterval> | undefined;
	private rest: ReturnType<typeof setTimeout> | undefined;

	ask(ask: BurnerAsk): { answer: Promise<BurnerAnswer>; cancel: () => void } {
		const id = this.nextId;
		this.nextId += 1;
		const answer = new Promise<BurnerAnswer>((resolve) => {
			this.pending.set(id, { resolve });
			try {
				this.open().postMessage({ id, ask });
			} catch {
				// the extension was updated or removed under this page
				this.end();
			}
		});
		return {
			answer,
			cancel: () => {
				const pending = this.pending.get(id);
				if (!pending) return;
				this.pending.delete(id);
				try {
					this.port?.postMessage({ cancel: id });
				} catch {
					// it ended already
				}
				pending.resolve({ refused: "ended" });
				this.restSoon();
			},
		};
	}

	private open(): chrome.runtime.Port {
		clearTimeout(this.rest);
		if (this.port) return this.port;
		const port = chrome.runtime.connect({ name: BURNER_PORT });
		port.onMessage.addListener((message: BurnerPortAnswer) => {
			const pending = this.pending.get(message.id);
			this.pending.delete(message.id);
			pending?.resolve(message.answer);
			this.restSoon();
		});
		port.onDisconnect.addListener(() => {
			if (this.port === port) this.end();
		});
		this.port = port;
		this.timer = setInterval(() => port.postMessage({ ping: true }), PING_MILLIS);
		return port;
	}

	private restSoon(): void {
		if (this.pending.size !== 0) return;
		clearTimeout(this.rest);
		this.rest = setTimeout(() => {
			if (this.pending.size === 0) this.end();
		}, REST_MILLIS);
	}

	private end(): void {
		clearInterval(this.timer);
		clearTimeout(this.rest);
		const port = this.port;
		this.port = null;
		try {
			port?.disconnect();
		} catch {
			// it ended already
		}
		for (const pending of this.pending.values()) pending.resolve({ refused: "not_ready", text: "browser_fill_ur_stopped" });
		this.pending.clear();
	}
}

/** A page's request for passkeys in its fields' own list, which waits for the person. */
type FieldPasskeys = { ask: Extract<PasskeyAsk, { kind: "get" }>; logins: BurnerLogin[] };

class Filler {
	private background = new Background();
	private layer = new BurnerLayer();
	private site = location.host;
	private fieldPasskeys: FieldPasskeys | null = null;
	private cancels = new Map<number, () => void>();

	start(): void {
		document.addEventListener("focusin", (event) => this.offer(event), true);
		document.addEventListener(
			"focusout",
			() => {
				if (!this.layer.open) this.layer.unmark();
			},
			true,
		);
		// the same by the keyboard, as a field with a list opens it
		document.addEventListener(
			"keydown",
			(event) => {
				if (!event.isTrusted || event.key !== "ArrowDown" || !event.altKey || this.layer.open) return;
				const field = event.composedPath()[0];
				if (!(field instanceof HTMLInputElement)) return;
				const kind = fieldKind(field, fieldsOf(field));
				if (!kind) return;
				event.preventDefault();
				event.stopPropagation();
				void this.open(field, kind);
			},
			true,
		);
		document.addEventListener(PASSKEY_ASK_EVENT, (event) => {
			let ask: PasskeyAsk;
			try {
				ask = JSON.parse((event as CustomEvent<string>).detail) as PasskeyAsk;
			} catch {
				return;
			}
			if (!ask || typeof ask.id !== "number") return;
			void this.passkey(ask);
		});
	}

	// ── Fields ────────────────────────────────────────────────────────────────

	private offer(event: FocusEvent): void {
		const field = event.composedPath()[0];
		if (this.layer.open || !(field instanceof HTMLInputElement)) return;
		const kind = fieldKind(field, fieldsOf(field));
		if (!kind || !chrome.runtime?.id) {
			this.layer.unmark();
			return;
		}
		this.layer.mark(field, getMessage("browser_fill_mark"), () => void this.open(field, kind));
	}

	private async open(field: HTMLInputElement, kind: FieldKind): Promise<void> {
		const request = this.background.ask({ ask: "logins", field: kind === "code" ? "code" : "password" });
		const title = this.site;
		this.layer.show(field, title, [getMessage("loading") || "…"], [], request.cancel);
		const answer = (await request.answer) as BurnerLogins;
		if (answer.refused === "ended" || !this.layer.open) return;
		if (answer.refused !== undefined || !answer.logins) {
			this.say(field, title, answer.text);
			return;
		}
		const rows: PanelRow[] = [];
		const makes: PanelRow = {
			text: getMessage("browser_fill_new_address"),
			press: () => void this.fill(field, title, { ask: "address" }),
		};
		const signsUp = answer.makes_address === true && makesAccount(fieldsOf(field));
		if (signsUp) rows.push(makes);
		if (kind === "username") rows.push(...this.passkeyRows());
		for (const login of answer.logins) {
			rows.push({
				text: login.username || login.title,
				under: login.username && login.title !== login.username ? login.title : undefined,
				press: () => {
					if (kind === "username" && !targets(field).passwords.length) {
						// the name alone is asked for here, and it takes no unlock
						this.layer.hide();
						this.put(field, { username: login.username });
						return;
					}
					void this.fill(field, title, { ask: "fill", entryId: login.entry_id, field: kind === "code" ? "code" : "password" });
				},
			});
		}
		if (!signsUp && answer.makes_address && kind === "username") rows.push(makes);
		const texts = [];
		if (answer.logins.length === 0 && !signsUp) texts.push(getMessage("browser_fill_none", this.site));
		if (answer.more) texts.push(getMessage("browser_fill_more"));
		this.layer.show(field, title, texts, rows, () => {});
	}

	private async fill(field: HTMLInputElement, title: string, ask: BurnerAsk): Promise<void> {
		const answer = (await this.unlocked(field, title, ask)) as BurnerFill | null;
		if (!answer) return;
		this.layer.hide();
		this.put(field, answer);
		if (answer.text) this.say(field, title, answer.text);
	}

	/** Asks for something that takes the person's unlock; null where nothing came. */
	private async unlocked(field: HTMLElement | null, title: string, ask: BurnerAsk): Promise<BurnerAnswer | null> {
		const request = this.background.ask(ask);
		this.layer.show(
			field,
			title,
			[getMessage("browser_fill_unlock_waits")],
			[{ text: getMessage("cancel"), press: () => this.layer.close() }],
			request.cancel,
		);
		const answer = await request.answer;
		if (answer.refused === undefined) return answer;
		// ended: the panel closed, and another may be open already
		if (answer.refused !== "ended" && this.layer.open) this.say(field, title, answer.text);
		return null;
	}

	/** Says text in the panel, or closes it where there is nothing to say. */
	private say(field: HTMLElement | null, title: string, text: string | undefined): void {
		const words = text ? getMessage(text) : "";
		if (!words) {
			this.layer.hide();
			return;
		}
		this.layer.show(field, title, [words], [{ text: getMessage("close"), press: () => this.layer.close() }], () => {});
	}

	/** Fills the form that field is in, and nothing else in the page. */
	private put(field: HTMLInputElement, answer: BurnerFill): void {
		if (!field.isConnected) return;
		const { names, passwords, codes } = targets(field);
		if (answer.code) {
			putCode(field, codes, textOfBase64(answer.code));
			return;
		}
		if (answer.username && names.length !== 0) setValue(names.at(-1) as HTMLInputElement, answer.username);
		if (answer.password) {
			const password = textOfBase64(answer.password);
			for (const target of passwords) setValue(target, password);
		}
	}

	// ── Passkeys ──────────────────────────────────────────────────────────────

	private answer(id: number, result: PasskeyAnswer["result"], passkey?: BurnerPasskey): void {
		const answer: PasskeyAnswer = { id, result };
		if (passkey?.credential_id && passkey.authenticator_data && passkey.client_data_json) {
			answer.credential = {
				credentialId: passkey.credential_id,
				authenticatorData: passkey.authenticator_data,
				clientDataJson: passkey.client_data_json,
				signature: passkey.signature,
				userHandle: passkey.user_handle,
				attestationObject: passkey.attestation_object,
				publicKey: passkey.public_key,
				publicKeyAlgorithm: passkey.public_key_algorithm,
			};
		}
		document.dispatchEvent(new CustomEvent(PASSKEY_ANSWER_EVENT, { detail: JSON.stringify(answer) }));
	}

	private async passkey(ask: PasskeyAsk): Promise<void> {
		if (ask.kind === "cancel") {
			this.cancels.get(ask.id)?.();
			if (this.fieldPasskeys?.ask.id === ask.id) this.fieldPasskeys = null;
			return;
		}
		if (!chrome.runtime?.id) return;
		this.answer(ask.id, "heard");
		if (this.layer.open && !(ask.kind === "get" && ask.conditional)) {
			// one question at a time
			this.answer(ask.id, "other");
			return;
		}
		if (ask.kind === "create") {
			await this.passkeyCreate(ask);
			return;
		}
		const list = this.background.ask({ ask: "passkeys", rpId: ask.rpId, credentialIds: ask.credentialIds });
		this.cancels.set(ask.id, list.cancel);
		const answer = (await list.answer) as BurnerLogins;
		this.cancels.delete(ask.id);
		if (answer.refused !== undefined || !answer.logins?.length) {
			this.answer(ask.id, "other");
			return;
		}
		if (ask.conditional) {
			this.fieldPasskeys = { ask, logins: answer.logins };
			return;
		}
		const title = getMessage("burner_provider_get_passkey", this.site);
		this.cancels.set(ask.id, () => this.layer.hide());
		this.layer.show(
			null,
			title,
			[],
			[
				...answer.logins.map((login) => ({
					text: login.username || login.title,
					under: login.username && login.title !== login.username ? login.title : undefined,
					press: () => void this.passkeyGet(ask, login, null, title),
				})),
				{
					text: getMessage("browser_fill_passkey_other"),
					press: () => {
						this.layer.hide();
						this.answer(ask.id, "other");
					},
				},
				{ text: getMessage("cancel"), press: () => this.layer.close() },
			],
			() => this.answer(ask.id, "refused"),
		);
	}

	private passkeyRows(): PanelRow[] {
		const passkeys = this.fieldPasskeys;
		if (!passkeys) return [];
		return passkeys.logins.map((login) => ({
			text: login.username || login.title,
			under: getMessage("burner_category_passkey"),
			press: () => {
				this.fieldPasskeys = null;
				const field = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
				void this.passkeyGet(passkeys.ask, login, field, this.site).then((done) => {
					// the page's request goes on waiting where nothing came of this
					if (!done) this.fieldPasskeys ??= passkeys;
				});
			},
		}));
	}

	/** Signs in with login's passkey; false where nothing was signed. */
	private async passkeyGet(
		ask: Extract<PasskeyAsk, { kind: "get" }>,
		login: BurnerLogin,
		field: HTMLElement | null,
		title: string,
	): Promise<boolean> {
		this.cancels.set(ask.id, () => this.layer.close());
		const answer = (await this.unlocked(field, title, {
			ask: "passkey.get",
			entryId: login.entry_id,
			rpId: ask.rpId,
			challenge: ask.challenge,
			credentialIds: ask.credentialIds,
		})) as BurnerPasskey | null;
		this.cancels.delete(ask.id);
		if (answer) {
			this.layer.hide();
			this.answer(ask.id, "done", answer);
			return true;
		}
		if (!ask.conditional) this.answer(ask.id, "refused");
		return false;
	}

	private async passkeyCreate(ask: Extract<PasskeyAsk, { kind: "create" }>): Promise<void> {
		// where Burner can't answer now, or has no passkeys for the site, the browser's own take it, with no question
		const ready = this.background.ask({ ask: "passkeys", rpId: ask.rpId, credentialIds: [] });
		this.cancels.set(ask.id, ready.cancel);
		const state = (await ready.answer) as BurnerLogins;
		if (state.refused !== undefined || !ask.algorithms.includes(-7)) {
			this.cancels.delete(ask.id);
			this.answer(ask.id, "other");
			return;
		}
		const title = getMessage("burner_provider_create_passkey", this.site);
		this.cancels.set(ask.id, () => this.layer.hide());
		this.layer.show(
			null,
			title,
			ask.userName ? [ask.userName.slice(0, 200)] : [],
			[
				{ text: getMessage("browser_fill_passkey_save"), press: () => void this.passkeySave(ask, title) },
				{
					text: getMessage("browser_fill_passkey_elsewhere"),
					press: () => {
						this.layer.hide();
						this.answer(ask.id, "other");
					},
				},
				{ text: getMessage("cancel"), press: () => this.layer.close() },
			],
			() => this.answer(ask.id, "refused"),
		);
	}

	private async passkeySave(ask: Extract<PasskeyAsk, { kind: "create" }>, title: string): Promise<void> {
		this.cancels.set(ask.id, () => this.layer.close());
		const request = {
			ask: "passkey.create" as const,
			rpId: ask.rpId,
			challenge: ask.challenge,
			credentialIds: ask.credentialIds,
			userHandle: ask.userHandle,
			userName: ask.userName,
			algorithms: ask.algorithms,
		};
		const waits = this.background.ask(request);
		this.layer.show(
			null,
			title,
			[getMessage("browser_fill_unlock_waits")],
			[{ text: getMessage("cancel"), press: () => this.layer.close() }],
			waits.cancel,
		);
		const answer = (await waits.answer) as BurnerPasskey;
		this.cancels.delete(ask.id);
		if (answer.refused === undefined) {
			this.layer.hide();
			this.answer(ask.id, "done", answer);
			return;
		}
		if (answer.refused !== "ended" && this.layer.open) this.say(null, title, answer.text);
		this.answer(ask.id, answer.refused === "held" ? "held" : answer.refused === "other" ? "other" : "refused");
	}
}

/** The input fields of the form that field is in, or of its page or component. */
function fieldsOf(field: HTMLInputElement): HTMLInputElement[] {
	const root = field.form ?? (field.getRootNode() as Document | ShadowRoot);
	const inputs = field.form ? [...field.form.elements] : [...root.querySelectorAll("input")];
	const fields = [];
	for (const input of inputs) {
		if (input instanceof HTMLInputElement && (input === field || visible(input))) fields.push(input);
		if (MAX_FIELDS <= fields.length) break;
	}
	return fields.includes(field) ? fields : [...fields, field];
}

function visible(field: HTMLElement): boolean {
	return field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && 0 < field.offsetWidth;
}

/** The fields that a login goes into: only ones that the person can see. */
function targets(field: HTMLInputElement): { names: HTMLInputElement[]; passwords: HTMLInputElement[]; codes: HTMLInputElement[] } {
	const fields = fieldsOf(field);
	const names: HTMLInputElement[] = [];
	const passwords: HTMLInputElement[] = [];
	const news: HTMLInputElement[] = [];
	const codes: HTMLInputElement[] = [];
	for (const one of fields) {
		const kind = fieldKind(one, fields);
		if (kind === "username") names.push(one);
		// a password goes into password fields alone, never into one that shows it
		else if (kind === "password" && one.type === "password") passwords.push(one);
		else if (kind === "new" && one.type === "password") news.push(one);
		else if (kind === "code") codes.push(one);
	}
	return { names, passwords: passwords.length !== 0 ? passwords : news, codes };
}

/** A code goes into its one field, or a digit into each of as many as it has. */
function putCode(field: HTMLInputElement, codes: HTMLInputElement[], code: string): void {
	const single = codes.filter((one) => one.maxLength === 1);
	if (single.length === code.length) {
		single.forEach((one, i) => setValue(one, code[i]));
		return;
	}
	setValue(field, code);
}

if (location.protocol === "https:" && ownTab(window)) new Filler().start();
