// Which fields Burner offers something for (src/content/burner-fields.ts), over forms
// as sites write them.
import { expect, test } from "vitest";
import { fieldKind, makesAccount, textOfBase64, type FieldKind, type FieldLike } from "../src/content/burner-fields";
import { ownTab, rpIdOfHost } from "../src/content/burner-passkey-protocol";

function field(type: string, more: Partial<FieldLike> = {}): FieldLike {
	return { type, name: "", id: "", autocomplete: "", maxLength: -1, disabled: false, readOnly: false, ...more };
}

function kinds(...fields: FieldLike[]): Array<FieldKind | null> {
	return fields.map((one) => fieldKind(one, fields));
}

test("a sign-in form takes a name and a password", () => {
	expect(kinds(field("text", { autocomplete: "username" }), field("password", { autocomplete: "current-password" }))).toEqual(["username", "password"]);
	expect(kinds(field("email", { name: "session[email]" }), field("password", { name: "session[password]" }))).toEqual(["username", "password"]);
	// nothing but the place says so
	expect(kinds(field("text", { name: "f1" }), field("password", { name: "f2" }))).toEqual(["username", "password"]);
});

test("a form that asks for a password twice, or says so, makes an account", () => {
	const signUp = [field("text", { name: "city" }), field("email", { name: "email" }), field("password"), field("password")];
	expect(kinds(...signUp)).toEqual([null, "username", "new", "new"]);
	expect(makesAccount(signUp)).toBe(true);
	expect(makesAccount([field("email"), field("password", { autocomplete: "new-password" })])).toBe(true);
	expect(makesAccount([field("email"), field("password")])).toBe(false);
	// a change of password: the old one's field takes the login's
	expect(kinds(field("password", { autocomplete: "current-password" }), field("password", { autocomplete: "new-password" }))).toEqual(["password", "new"]);
});

test("a code's field is told by its hint or its name", () => {
	expect(kinds(field("text", { autocomplete: "one-time-code" }))).toEqual(["code"]);
	expect(kinds(field("tel", { name: "totpPin" }))).toEqual(["code"]);
	expect(kinds(field("text", { id: "verification_code" }))).toEqual(["code"]);
	expect(kinds(field("password", { name: "otp" }))).toEqual(["code"]);
});

test("fields that are no login's are left alone", () => {
	expect(kinds(field("search", { name: "q" }))).toEqual([null]);
	expect(kinds(field("text", { name: "username" }))).toEqual([null]);
	// a newsletter's
	expect(kinds(field("email", { name: "email" }))).toEqual([null]);
	expect(kinds(field("text", { autocomplete: "cc-number" }), field("password", { name: "cvc" }))[0]).toBeNull();
	expect(kinds(field("text", { name: "zipcode" }), field("text", { name: "promo_code" }))).toEqual([null, null]);
	expect(kinds(field("text", { autocomplete: "username", disabled: true }), field("password", { readOnly: true }))).toEqual([null, null]);
	expect(kinds(field("checkbox", { name: "login" }), field("hidden", { name: "email" }), field("password"))).toEqual([null, null, "password"]);
});

test("a page that asks for the name alone first takes one where it says so", () => {
	expect(kinds(field("email", { autocomplete: "username" }))).toEqual(["username"]);
	expect(kinds(field("text", { autocomplete: "username webauthn" }))).toEqual(["username"]);
	expect(kinds(field("email", { autocomplete: "email" }))).toEqual(["username"]);
});

test("a filled value is the text that the app wrote", () => {
	expect(textOfBase64(Buffer.from("p4sswörd 🔑").toString("base64"))).toBe("p4sswörd 🔑");
});

test("a page asks for passkeys of its own host or a parent's alone", () => {
	expect(rpIdOfHost("site.example", "site.example")).toBe(true);
	expect(rpIdOfHost("site.example", "login.site.example")).toBe(true);
	expect(rpIdOfHost("site.example", "othersite.example")).toBe(false);
	expect(rpIdOfHost("example", "site.example")).toBe(false);
	expect(rpIdOfHost("login.site.example", "site.example")).toBe(false);
});

test("a frame counts only where every frame above it is of its site", () => {
	const frame = (origin: string, parent?: unknown) => {
		const one = { location: { origin } } as Record<string, unknown>;
		one.parent = parent ?? one;
		return one as unknown as Window;
	};
	const top = frame("https://site.example");
	expect(ownTab(top)).toBe(true);
	expect(ownTab(frame("https://site.example", top))).toBe(true);
	expect(ownTab(frame("https://site.example", frame("https://other.example", top)))).toBe(false);
	// a parent of another site doesn't let itself be read
	const closed = {} as Record<string, unknown>;
	Object.defineProperty(closed, "location", {
		get() {
			throw new Error("SecurityError");
		},
	});
	closed.parent = top;
	expect(ownTab(frame("https://site.example", closed))).toBe(false);
});
