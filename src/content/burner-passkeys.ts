// Burner's passkeys for the page's own calls: navigator.credentials.get and create.
// It runs in the page's world, only while this browser is connected to Burner
// (burner/scripts.ts), and only at https in the tab's own site.
//
// A call goes to Burner first. Where Burner has nothing for it, or the person picks
// another passkey, the browser's own call runs with what the page gave, so nothing
// that worked before stops working. The person chooses in Burner's panel and unlocks
// the computer; the signature is made in the app, and no key comes here.

import {
	base64OfBytes,
	base64UrlOfBase64,
	bytesOfBase64,
	ownTab,
	PASSKEY_ANSWER_EVENT,
	PASSKEY_ASK_EVENT,
	rpIdOfHost,
	type PasskeyAnswer,
	type PasskeyAsk,
} from "./burner-passkey-protocol";

type Credential = NonNullable<PasskeyAnswer["credential"]>;
type AskOf<Kind extends PasskeyAsk["kind"]> = Extract<PasskeyAsk, { kind: Kind }>;

function start(): void {
	const container = window.CredentialsContainer?.prototype;
	if (!container || !window.PublicKeyCredential || !window.AuthenticatorAssertionResponse || !window.AuthenticatorAttestationResponse) return;
	const nativeGet = container.get;
	const nativeCreate = container.create;

	const waiting = new Map<number, (answer: PasskeyAnswer) => void>();
	let nextId = 1;
	document.addEventListener(PASSKEY_ANSWER_EVENT, (event) => {
		try {
			const answer = JSON.parse((event as CustomEvent<string>).detail) as PasskeyAnswer;
			waiting.get(answer.id)?.(answer);
		} catch {
			// not ours
		}
	});
	const send = (ask: PasskeyAsk) => {
		document.dispatchEvent(new CustomEvent(PASSKEY_ASK_EVENT, { detail: JSON.stringify(ask) }));
	};

	/** Burner's answer; other where nobody hears. */
	const ask = (
		request: Omit<AskOf<"get">, "id"> | Omit<AskOf<"create">, "id">,
		signal: AbortSignal | undefined | null,
	): Promise<PasskeyAnswer> =>
		new Promise((resolve, reject) => {
			const id = nextId;
			nextId += 1;
			let heard = false;
			const cancel = () => {
				end();
				send({ id, kind: "cancel" });
				reject(signal?.reason);
			};
			const end = () => {
				waiting.delete(id);
				signal?.removeEventListener("abort", cancel);
			};
			waiting.set(id, (answer) => {
				heard = true;
				if (answer.result === "heard") return;
				end();
				resolve(answer);
			});
			signal?.addEventListener("abort", cancel, { once: true });
			// events are answered before this returns
			send({ ...request, id } as PasskeyAsk);
			if (!heard) {
				end();
				resolve({ id, result: "other" });
			}
		});

	const refusal = (answer: PasskeyAnswer): DOMException =>
		answer.result === "held"
			? new DOMException("The account has a passkey here.", "InvalidStateError")
			: new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");

	container.get = async function get(options?: CredentialRequestOptions) {
		const native = (changed = options) => Reflect.apply(nativeGet, this, [changed]) as Promise<globalThis.Credential | null>;
		const publicKey = options?.publicKey;
		const rpId = publicKey?.rpId ?? location.hostname;
		if (!publicKey?.challenge || !rpIdOfHost(rpId, location.hostname)) return native();
		options?.signal?.throwIfAborted();
		const request = {
			kind: "get" as const,
			rpId,
			challenge: base64OfBytes(publicKey.challenge),
			credentialIds: (publicKey.allowCredentials ?? []).map((credential) => base64OfBytes(credential.id)),
			conditional: options?.mediation === "conditional",
		};
		if (!request.conditional) {
			const answer = await ask(request, options?.signal);
			if (answer.result === "other") return native();
			if (answer.result !== "done" || !answer.credential) throw refusal(answer);
			return assertion(answer.credential);
		}
		// passkeys in a field's own list: the browser's and Burner's stand side by side, and
		// the one that the person picks ends the other
		const own = new AbortController();
		const others = new AbortController();
		const signals = (mine: AbortSignal) => (options?.signal ? AbortSignal.any([mine, options.signal]) : mine);
		return new Promise((resolve, reject) => {
			native({ ...options, signal: signals(others.signal) }).then(
				(credential) => {
					own.abort();
					resolve(credential);
				},
				(err) => {
					// one that Burner's answer ended has nobody waiting for it
					own.abort();
					reject(err);
				},
			);
			ask(request, signals(own.signal)).then(
				(answer) => {
					if (answer.result !== "done" || !answer.credential) return;
					resolve(assertion(answer.credential));
					others.abort();
				},
				() => {},
			);
		});
	};

	container.create = async function create(options?: CredentialCreationOptions) {
		const native = () => Reflect.apply(nativeCreate, this, [options]) as Promise<globalThis.Credential | null>;
		const publicKey = options?.publicKey;
		const rpId = publicKey?.rp?.id ?? location.hostname;
		if (
			!publicKey?.challenge ||
			!publicKey.user?.id ||
			!rpIdOfHost(rpId, location.hostname) ||
			publicKey.authenticatorSelection?.authenticatorAttachment === "cross-platform" ||
			(options as { mediation?: string }).mediation === "conditional"
		) {
			return native();
		}
		options?.signal?.throwIfAborted();
		const answer = await ask(
			{
				kind: "create",
				rpId,
				challenge: base64OfBytes(publicKey.challenge),
				credentialIds: (publicKey.excludeCredentials ?? []).map((credential) => base64OfBytes(credential.id)),
				userHandle: base64OfBytes(publicKey.user.id),
				userName: String(publicKey.user.name ?? ""),
				algorithms: algorithmsOf(publicKey.pubKeyCredParams),
			},
			options?.signal,
		);
		if (answer.result === "other") return native();
		if (answer.result !== "done" || !answer.credential) throw refusal(answer);
		return registration(answer.credential, publicKey.extensions?.credProps === true);
	};

	// a site asks this before it offers passkeys: Burner is one that checks the person
	const named = window.PublicKeyCredential;
	named.isUserVerifyingPlatformAuthenticatorAvailable = async () => true;
}

/** What a site takes; one that names nothing takes these two (WebAuthn, create). */
function algorithmsOf(params: PublicKeyCredentialParameters[] | undefined): number[] {
	return params?.length ? params.filter((param) => param.type === "public-key").map((param) => param.alg) : [-7, -257];
}

function buffer(value: string | undefined): ArrayBuffer {
	return bytesOfBase64(value ?? "").buffer;
}

function shaped<T extends object>(prototype: T, values: Record<string, unknown>): T {
	const made = Object.create(prototype) as T;
	for (const [name, value] of Object.entries(values)) {
		Object.defineProperty(made, name, { value, enumerable: typeof value !== "function", configurable: true });
	}
	return made;
}

function credentialOf(credential: Credential, response: object, responseJson: object, extensions: object): PublicKeyCredential {
	const id = base64UrlOfBase64(credential.credentialId);
	return shaped(PublicKeyCredential.prototype, {
		id,
		rawId: buffer(credential.credentialId),
		type: "public-key",
		authenticatorAttachment: "platform",
		response,
		getClientExtensionResults: () => ({ ...extensions }),
		toJSON: () => ({
			id,
			rawId: id,
			type: "public-key",
			authenticatorAttachment: "platform",
			response: responseJson,
			clientExtensionResults: { ...extensions },
		}),
	});
}

/** A sign-in as the page expects it of the browser. */
function assertion(credential: Credential): PublicKeyCredential {
	const response = shaped(AuthenticatorAssertionResponse.prototype, {
		clientDataJSON: buffer(credential.clientDataJson),
		authenticatorData: buffer(credential.authenticatorData),
		signature: buffer(credential.signature),
		userHandle: credential.userHandle ? buffer(credential.userHandle) : null,
	});
	return credentialOf(
		credential,
		response,
		{
			clientDataJSON: base64UrlOfBase64(credential.clientDataJson),
			authenticatorData: base64UrlOfBase64(credential.authenticatorData),
			signature: base64UrlOfBase64(credential.signature ?? ""),
			...(credential.userHandle ? { userHandle: base64UrlOfBase64(credential.userHandle) } : {}),
		},
		{},
	);
}

/** A new passkey as the page expects it of the browser. */
function registration(credential: Credential, asksProps: boolean): PublicKeyCredential {
	const algorithm = credential.publicKeyAlgorithm ?? -7;
	const response = shaped(AuthenticatorAttestationResponse.prototype, {
		clientDataJSON: buffer(credential.clientDataJson),
		attestationObject: buffer(credential.attestationObject),
		getAuthenticatorData: () => buffer(credential.authenticatorData),
		getPublicKey: () => buffer(credential.publicKey),
		getPublicKeyAlgorithm: () => algorithm,
		getTransports: () => ["internal"],
	});
	return credentialOf(
		credential,
		response,
		{
			clientDataJSON: base64UrlOfBase64(credential.clientDataJson),
			attestationObject: base64UrlOfBase64(credential.attestationObject ?? ""),
			authenticatorData: base64UrlOfBase64(credential.authenticatorData),
			publicKey: base64UrlOfBase64(credential.publicKey ?? ""),
			publicKeyAlgorithm: algorithm,
			transports: ["internal"],
		},
		asksProps ? { credProps: { rk: true } } : {},
	);
}

if (location.protocol === "https:" && ownTab(window)) start();
