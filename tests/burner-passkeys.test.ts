// Burner's passkeys in the page's own world (src/content/burner-passkeys.ts): a page
// gets from Burner what it would get from the browser, and wherever Burner has nothing
// the browser's own call runs with what the page gave.
import { beforeEach, expect, test, vi } from "vitest";
import { PASSKEY_ANSWER_EVENT, PASSKEY_ASK_EVENT, type PasskeyAnswer, type PasskeyAsk } from "../src/content/burner-passkey-protocol";

const base64 = (text: string) => Buffer.from(text).toString("base64");
const bytes = (text: string) => new TextEncoder().encode(text);
const NATIVE = { native: true };

class Container {
	calls: Array<[string, unknown]> = [];
	async get(asked?: unknown): Promise<unknown> {
		const options = asked as { mediation?: string; signal?: AbortSignal } | undefined;
		this.calls.push(["get", options]);
		if (options?.mediation !== "conditional") return NATIVE;
		return new Promise((_resolve, reject) => {
			options.signal?.addEventListener("abort", () => reject(options.signal?.reason));
		});
	}
	async create(options?: unknown): Promise<unknown> {
		this.calls.push(["create", options]);
		return NATIVE;
	}
}

let container: Container;
let asks: PasskeyAsk[];
let page: EventTarget;

function answer(value: PasskeyAnswer): void {
	page.dispatchEvent(new CustomEvent(PASSKEY_ANSWER_EVENT, { detail: JSON.stringify(value) }));
}

async function load(reply: (ask: PasskeyAsk) => void, protocol = "https:"): Promise<void> {
	vi.resetModules();
	asks = [];
	page = new EventTarget();
	page.addEventListener(PASSKEY_ASK_EVENT, (event) => {
		const ask = JSON.parse((event as CustomEvent<string>).detail) as PasskeyAsk;
		asks.push(ask);
		reply(ask);
	});
	class FakeContainer extends Container {}
	// each load patches methods of its own
	FakeContainer.prototype.get = Container.prototype.get;
	FakeContainer.prototype.create = Container.prototype.create;
	const place = { protocol, hostname: "login.site.example", origin: `${protocol}//login.site.example` };
	class PublicKeyCredential {}
	class AuthenticatorAssertionResponse {}
	class AuthenticatorAttestationResponse {}
	const globals: Record<string, unknown> = {
		CredentialsContainer: FakeContainer,
		PublicKeyCredential,
		AuthenticatorAssertionResponse,
		AuthenticatorAttestationResponse,
		location: place,
	};
	const frame = { ...globals } as Record<string, unknown>;
	frame.parent = frame;
	vi.stubGlobal("window", frame);
	vi.stubGlobal("document", page);
	for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
	await import("../src/content/burner-passkeys");
	container = new FakeContainer();
}

const heard = (id: number) => answer({ id, result: "heard" });

const signed = {
	credentialId: base64("credential??>"),
	authenticatorData: base64("auth"),
	clientDataJson: base64("{}"),
	signature: base64("sig"),
	userHandle: base64("user"),
};

const getOptions = () => ({ publicKey: { challenge: bytes("challenge"), rpId: "site.example", allowCredentials: [{ type: "public-key", id: bytes("c1") }] } });

beforeEach(() => {
	vi.stubGlobal("CustomEvent", globalThis.CustomEvent);
});

test("a sign-in that Burner signs looks as the browser's own", async () => {
	await load(({ id }) => {
		heard(id);
		queueMicrotask(() => answer({ id, result: "done", credential: signed }));
	});
	const credential = (await container.get(getOptions())) as PublicKeyCredential;
	expect(asks).toEqual([
		{ id: 1, kind: "get", rpId: "site.example", challenge: base64("challenge"), credentialIds: [base64("c1")], conditional: false },
	]);
	expect(container.calls).toEqual([]);
	expect(credential).toBeInstanceOf(PublicKeyCredential);
	expect(credential.id).toBe(Buffer.from("credential??>").toString("base64url"));
	expect(Buffer.from(credential.rawId).toString()).toBe("credential??>");
	const response = credential.response as AuthenticatorAssertionResponse;
	expect(response).toBeInstanceOf(AuthenticatorAssertionResponse);
	expect(Buffer.from(response.signature).toString()).toBe("sig");
	expect(Buffer.from(response.userHandle as ArrayBuffer).toString()).toBe("user");
	expect(credential.toJSON()).toMatchObject({ type: "public-key", response: { signature: Buffer.from("sig").toString("base64url") } });
});

test("where nobody hears, Burner has none or the person takes another, the browser's call runs unchanged", async () => {
	const options = getOptions();
	await load(() => {});
	expect(await container.get(options)).toBe(NATIVE);
	expect(container.calls).toEqual([["get", options]]);

	await load(({ id }) => {
		heard(id);
		queueMicrotask(() => answer({ id, result: "other" }));
	});
	expect(await container.get(options)).toBe(NATIVE);
	expect(await container.create({ publicKey: { challenge: bytes("c"), rp: {}, user: { id: bytes("u"), name: "me" }, pubKeyCredParams: [] } })).toBe(NATIVE);
	expect(asks.at(-1)).toMatchObject({ kind: "create", rpId: "login.site.example", algorithms: [-7, -257] });
});

test("another site's passkey, a security key and a password are the browser's alone", async () => {
	await load(({ id }) => answer({ id, result: "done", credential: signed }));
	await container.get({ publicKey: { challenge: bytes("c"), rpId: "other.example" } });
	await container.get({ password: true });
	await container.create({
		publicKey: { challenge: bytes("c"), rp: { id: "site.example" }, user: { id: bytes("u"), name: "me" }, authenticatorSelection: { authenticatorAttachment: "cross-platform" } },
	});
	expect(asks).toEqual([]);
	expect(container.calls.length).toBe(3);
});

test("a refusal is the browser's own refusal", async () => {
	await load(({ id }) => {
		heard(id);
		queueMicrotask(() => answer({ id, result: "refused" }));
	});
	await expect(container.get(getOptions())).rejects.toMatchObject({ name: "NotAllowedError" });
	await load(({ id }) => {
		heard(id);
		queueMicrotask(() => answer({ id, result: "held" }));
	});
	await expect(
		container.create({ publicKey: { challenge: bytes("c"), rp: {}, user: { id: bytes("u"), name: "me" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }] } }),
	).rejects.toMatchObject({ name: "InvalidStateError" });
});

test("a page that takes its request back takes it back in the app", async () => {
	await load(({ id, kind }) => {
		if (kind !== "cancel") heard(id);
	});
	const controller = new AbortController();
	const waits = container.get({ ...getOptions(), signal: controller.signal });
	controller.abort();
	await expect(waits).rejects.toMatchObject({ name: "AbortError" });
	expect(asks.at(-1)).toEqual({ id: 1, kind: "cancel" });
});

test("in a field's list the browser's passkeys wait beside Burner's, and the picked one ends the other", async () => {
	let id = 0;
	await load((ask) => {
		id = ask.id;
		if (ask.kind !== "cancel") heard(ask.id);
	});
	const waits = container.get({ ...getOptions(), mediation: "conditional" }) as Promise<PublicKeyCredential>;
	expect(container.calls.length).toBe(1);
	expect(asks[0]).toMatchObject({ conditional: true });
	answer({ id, result: "done", credential: signed });
	expect((await waits).type).toBe("public-key");
	expect((container.calls[0][1] as { signal: AbortSignal }).signal.aborted).toBe(true);
});

test("a new passkey carries what a site reads of one", async () => {
	await load(({ id }) => {
		heard(id);
		queueMicrotask(() =>
			answer({
				id,
				result: "done",
				credential: { ...signed, attestationObject: base64("att"), publicKey: base64("spki"), publicKeyAlgorithm: -7 },
			}),
		);
	});
	const credential = (await container.create({
		publicKey: {
			challenge: bytes("c"),
			rp: { id: "site.example" },
			user: { id: bytes("u"), name: "me" },
			pubKeyCredParams: [{ type: "public-key", alg: -7 }],
			extensions: { credProps: true },
		},
	})) as PublicKeyCredential;
	const response = credential.response as AuthenticatorAttestationResponse;
	expect(Buffer.from(response.attestationObject).toString()).toBe("att");
	expect(Buffer.from(response.getPublicKey() as ArrayBuffer).toString()).toBe("spki");
	expect(response.getPublicKeyAlgorithm()).toBe(-7);
	expect(response.getTransports()).toEqual(["internal"]);
	expect(credential.getClientExtensionResults()).toEqual({ credProps: { rk: true } });
	expect(asks[0]).toMatchObject({ userHandle: base64("u"), userName: "me", algorithms: [-7] });
});

test("a page without https keeps the browser's calls", async () => {
	await load(({ id }) => answer({ id, result: "done", credential: signed }), "http:");
	expect(await container.get(getOptions())).toBe(NATIVE);
	expect(asks).toEqual([]);
});
