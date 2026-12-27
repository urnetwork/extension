// Burner in web pages: what the extension's parts say to each other.
//
//   • a page's content script (src/content/burner-fill.ts) asks the background
//     (src/burner/background.ts) over a port of its own, which ends with the page, so
//     a prompt that waits ends too;
//   • the background and the popup ask the URnetwork app, or ur, on this computer
//     through the browser's native messaging (src/burner/session.ts, host.ts).
//
// The app decides everything: which logins a site has, whether a request is
// answered, and what is said to the person, by the id of a text in _locales. The
// extension draws it. It keeps one id in its storage, which says which browser asks
// and opens nothing: each password, code, address and passkey takes an unlock of the
// computer (urnetwork/sidecar, mail_browser.go).

/** The port of a page's content script. */
export const BURNER_PORT = "urnetwork-burner";

/** What the popup draws. */
export type BurnerView = {
	/** unpaired, waiting, paired, not_ready: the app's word. "" until it is read */
	state: "" | "unpaired" | "waiting" | "paired" | "not_ready";
	/** six digits in two groups, while the person compares */
	code?: string;
	/** the network whose Burner answers */
	network?: string;
	/** the id of the text that says how it stands */
	text: string;
	/** what the button does: pair, unpair, open_app, or none */
	action?: "" | "pair" | "unpair" | "open_app";
};

/** One login of the page's site, without a secret. */
export type BurnerLogin = {
	entry_id: string;
	title: string;
	username: string;
	password?: boolean;
	code?: boolean;
	passkey?: boolean;
};

/** An answer that gives nothing: why, and the text that says so, "" for none. */
export type BurnerRefusal = { refused?: string; text?: string };

export type BurnerLogins = BurnerRefusal & {
	logins?: BurnerLogin[];
	more?: boolean;
	makes_address?: boolean;
};

/** What is filled in. password and code are base64. Never stored, never logged. */
export type BurnerFill = BurnerRefusal & {
	username?: string;
	password?: string;
	code?: string;
};

/** One signature or one new passkey. Every value but the number is base64. */
export type BurnerPasskey = BurnerRefusal & {
	credential_id?: string;
	authenticator_data?: string;
	client_data_json?: string;
	signature?: string;
	user_handle?: string;
	attestation_object?: string;
	public_key?: string;
	public_key_algorithm?: number;
};

/** What a page asks. The page's address isn't in it: the browser names it. */
export type BurnerAsk =
	| { ask: "logins"; field?: "password" | "code" }
	| { ask: "fill"; entryId: string; field: "password" | "code" }
	| { ask: "address" }
	| { ask: "passkeys"; rpId: string; credentialIds: string[] }
	| { ask: "passkey.get"; entryId: string; rpId: string; challenge: string; credentialIds: string[] }
	| {
			ask: "passkey.create";
			rpId: string;
			challenge: string;
			credentialIds: string[];
			userHandle: string;
			userName: string;
			algorithms: number[];
	  };

export type BurnerAnswer = BurnerLogins | BurnerFill | BurnerPasskey;

/** From the content script: a request, one to take back, or a sign of life. */
export type BurnerPortMessage = { id: number; ask: BurnerAsk } | { cancel: number } | { ping: true };

/** To the content script. */
export type BurnerPortAnswer = { id: number; answer: BurnerAnswer };
