// What Burner's script in the page's own world (burner-passkeys.ts) and the one beside
// it (burner-fill.ts) say to each other, over events on the document. The page can hear
// and forge them, and gains nothing by it: a request is what the page may ask of the
// browser itself, the browser names the page's address, and an answer goes to the page
// anyway. `detail` is a JSON string, since objects do not cross between the worlds in
// Firefox. Bytes are base64.

export const PASSKEY_ASK_EVENT = "urnetwork:burner-passkey-ask";
export const PASSKEY_ANSWER_EVENT = "urnetwork:burner-passkey-answer";

export type PasskeyAsk =
	| { id: number; kind: "get"; rpId: string; challenge: string; credentialIds: string[]; conditional: boolean }
	| {
			id: number;
			kind: "create";
			rpId: string;
			challenge: string;
			credentialIds: string[];
			userHandle: string;
			userName: string;
			algorithms: number[];
	  }
	| { id: number; kind: "cancel" };

export type PasskeyAnswer = {
	id: number;
	/** heard: this browser is connected, and an answer follows */
	/** other: the browser's own passkeys have it. held: Burner has one for the account */
	result: "heard" | "other" | "refused" | "held" | "done";
	credential?: {
		credentialId: string;
		authenticatorData: string;
		clientDataJson: string;
		signature?: string;
		userHandle?: string;
		attestationObject?: string;
		publicKey?: string;
		publicKeyAlgorithm?: number;
	};
};

export function bytesOfBase64(value: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

export function base64OfBytes(value: ArrayBuffer | ArrayBufferView): string {
	const bytes = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export function base64UrlOfBase64(value: string): string {
	return value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Whether a page of host may use passkeys of rpId, as far as a name alone tells. */
export function rpIdOfHost(rpId: string, host: string): boolean {
	return rpId === host || (rpId.includes(".") && host.endsWith("." + rpId));
}

/** Whether every frame from this one up to the tab's is of this one's origin. */
export function ownTab(frame: Window): boolean {
	const origin = frame.location.origin;
	for (let at = frame; at !== at.parent; ) {
		at = at.parent;
		try {
			if (at.location.origin !== origin) return false;
		} catch {
			return false;
		}
	}
	return true;
}
