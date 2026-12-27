// What Connect Burner asks the browser for, and nothing asks before
// (manifest.config.ts has all of it as optional): to talk to the app on this
// computer, and to offer logins in web pages. An update of the extension therefore
// asks nobody anything, and without it no script of Burner's runs in any page.

/** Firefox has a word of its own for what leaves the browser, from version 140 on. */
type Access = chrome.permissions.Permissions & { data_collection?: string[] };

const DATA_COLLECTION_FIREFOX = 140;

export function burnerAccess(userAgent: string = globalThis.navigator?.userAgent ?? ""): Access {
	const access: Access = { permissions: ["nativeMessaging", "scripting"], origins: ["<all_urls>"] };
	const firefox = /\bFirefox\/(\d+)/.exec(userAgent);
	if (firefox && DATA_COLLECTION_FIREFOX <= Number(firefox[1])) {
		// the app on this computer gets the site's address, and what it fills in comes from there
		access.data_collection = ["authenticationInfo", "browsingActivity"];
	}
	return access;
}

export async function burnerAccessGranted(): Promise<boolean> {
	try {
		return (await chrome.permissions.contains({ permissions: ["nativeMessaging", "scripting"], origins: ["<all_urls>"] })) === true;
	} catch {
		return false;
	}
}

/**
 * Asks the browser. Call it in the click itself, with nothing awaited before it
 * (utils/alerts-permission.ts says why). The popup can close while the browser asks,
 * so what a grant does is the background's (permissions.onAdded).
 */
export function requestBurnerAccess(): Promise<boolean> {
	try {
		return chrome.permissions.request(burnerAccess()).then(
			(granted) => granted === true,
			() => false,
		);
	} catch {
		return Promise.resolve(false);
	}
}

/** Whether a permissions event is about what Burner needs. */
export function concernsBurner(permissions: chrome.permissions.Permissions | undefined): boolean {
	return (
		permissions?.permissions?.some((name) => name === "nativeMessaging" || name === "scripting") === true ||
		permissions?.origins?.includes("<all_urls>") === true
	);
}
