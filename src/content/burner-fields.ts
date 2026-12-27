// Which fields of a page Burner offers something for, and how a value gets into one.
// It looks at a field's own attributes and its form's other fields, and at nothing
// else in the page: no text, no value.

/** What a field takes. "new" is the password of a form that makes an account. */
export type FieldKind = "username" | "password" | "new" | "code";

/** The part of an input element that decides. */
export type FieldLike = {
	type: string;
	name: string;
	id: string;
	autocomplete: string;
	inputMode?: string;
	maxLength: number;
	disabled: boolean;
	readOnly: boolean;
};

const TEXT_TYPES = new Set(["text", "email", "tel", "number", ""]);
const CODE_NAME = /(^|[^a-z])(otp|totp|mfa|2fa|tfa|one.?time.?(code|password|pass)|(verification|security|auth|authentication|login).?code|passcode)([^a-z]|$)/i;
const USER_NAME = /(^|[^a-z])(user.?(name|id)?|login(.?(id|name))?|e.?mail(.?address)?|account(.?name)?)([^a-z]|$)/i;

function tokens(field: FieldLike): string[] {
	return field.autocomplete.toLowerCase().split(/\s+/).filter(Boolean);
}

function named(field: FieldLike, pattern: RegExp): boolean {
	// camelCase and snake_case read as words
	return [field.name, field.id].some((name) => pattern.test(name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ")));
}

/** Whether the person could type into it. */
export function usable(field: FieldLike): boolean {
	return !field.disabled && !field.readOnly && (field.type === "password" || TEXT_TYPES.has(field.type));
}

/**
 * What field takes, null for one that Burner leaves alone. others are the fields of
 * the same form in the page's order, itself among them.
 */
export function fieldKind(field: FieldLike, others: FieldLike[]): FieldKind | null {
	if (!usable(field)) return null;
	const hints = tokens(field);
	if (hints.includes("one-time-code")) return "code";
	const passwords = others.filter((other) => other.type === "password" && usable(other) && !tokens(other).includes("one-time-code"));
	if (field.type === "password") {
		if (hints.includes("new-password")) return "new";
		if (hints.includes("current-password")) return "password";
		if (named(field, CODE_NAME)) return "code";
		// a form that asks for the same password twice makes one
		return 2 <= passwords.length && !passwords.some((other) => tokens(other).includes("current-password")) ? "new" : "password";
	}
	if (hints.some((hint) => hint.startsWith("cc-"))) return null;
	if (hints.includes("username") || hints.includes("webauthn")) return "username";
	if (named(field, CODE_NAME) && !hints.includes("email")) return "code";
	const mayBeName = hints.includes("email") || field.type === "email" || named(field, USER_NAME);
	if (passwords.length !== 0) {
		// the field right before the password, or one that says so itself
		const before = others.slice(0, others.indexOf(passwords[0])).filter((other) => other.type !== "password" && usable(other));
		return mayBeName || before.at(-1) === field ? "username" : null;
	}
	// a page that asks for the name first and for the password on the next one: only a field
	// that a browser would fill too, so that a newsletter's field is left alone
	return hints.includes("email") && others.length <= 2 ? "username" : null;
}

/** Whether the form makes an account rather than signing in. */
export function makesAccount(fields: FieldLike[]): boolean {
	return fields.some((field) => fieldKind(field, fields) === "new");
}

/**
 * Puts value into a field as typing would leave it. The isolated world has its own
 * setter, so a page's framework sees the change by the event, as it does typing.
 */
export function setValue(field: HTMLInputElement, value: string): void {
	field.focus();
	field.value = value;
	field.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText" }));
	field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
}

/** base64 as the app writes bytes, to the text that they are. */
export function textOfBase64(value: string): string {
	const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} finally {
		bytes.fill(0);
	}
}
