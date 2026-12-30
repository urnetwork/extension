// What the connect screen (popup/components/ConnectScreen.tsx) reads as the
// popup opens, and what changes while those reads are out: the location, the
// location sync toggle and its position, and what WebRTC is held to.
//
// Until 2026-12-25 the answer was shown whatever had changed since it was
// asked for. When an app moved the device to another location while the popup
// was opening, the popup showed it for a moment and then went back to the
// location from before, until the next change. The toggle's second read, after
// a save that failed, was shown the same way. And a location the background had
// stored (persistLocation) read as none, so a popup opened again showed the
// best available provider in its place.
//
// And what Connect asks the background for: the location the card shows. From
// 2026-02-09 to 2026-12-25 it asked for the best available provider whatever the
// card showed.
//
// And that a picked device or collection stays the picked one. Until 2026-12-25
// the card, and with it Connect, went over to another collection as soon as the
// list changed.
//
// The screen's own effects run here (react-dom/server runs none): a small
// hooks runtime stands in for react, and what the screen returns is looked at
// as it is, with none of its children rendered. Every answer holds what was
// true when it was asked for, and is given when the test says so.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { networkToken } from "./bridge/fake-api";
import { installChromeMock, message, type ChromeMock } from "./chrome-mock";
import { GET_WEBRTC_PROTECTION, WEBRTC_PROTECTION_CHANGED } from "../src/utils/privacy-settings";
import { STORAGE_KEY_GEO_ENABLED, STORAGE_KEY_GEO_POSITION } from "../src/content/geo-protocol";
import { NO_HOSTED_PROXIES_VIEW } from "../src/utils/hosted-proxies";
import type { ConnectLocation } from "../src/utils/sdk-types";

type Hook = "useState" | "useRef" | "useCallback" | "useEffect";
type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | void };

// One component's hooks: a render calls it, then the effects whose
// dependencies changed.
class HooksRuntime {
	private slots: Slot[] = [];
	private cursor = 0;
	private effects: Array<() => void> = [];
	private dirty = true;
	private shown: ReactNode = null;
	private readonly component: () => ReactNode;

	constructor(component: () => ReactNode) {
		this.component = component;
	}

	// the slot of the hook called now, and whether its dependencies are new
	private next(deps?: readonly unknown[]): { slot: Slot; first: boolean; changed: boolean } {
		const first = this.cursor === this.slots.length;
		if (first) this.slots.push({});
		const slot = this.slots[this.cursor++];
		const kept = slot.deps;
		const changed = first || !deps || !kept || deps.some((dep, i) => !Object.is(dep, kept[i]));
		slot.deps = deps;
		return { slot, first, changed };
	}

	useState = (initial: unknown): unknown[] => {
		const { slot, first } = this.next();
		if (first) slot.value = typeof initial === "function" ? (initial as () => unknown)() : initial;
		const set = (next: unknown) => {
			slot.value = typeof next === "function" ? (next as (value: unknown) => unknown)(slot.value) : next;
			this.dirty = true;
		};
		return [slot.value, set];
	};
	useRef = (initial: unknown): unknown => {
		const { slot, first } = this.next();
		if (first) slot.value = { current: initial };
		return slot.value;
	};
	useCallback = (fn: unknown, deps: readonly unknown[]): unknown => {
		const { slot, changed } = this.next(deps);
		if (changed) slot.value = fn;
		return slot.value;
	};
	useEffect = (run: () => (() => void) | void, deps?: readonly unknown[]): void => {
		const { slot, changed } = this.next(deps);
		if (!changed) return;
		this.effects.push(() => {
			slot.cleanup?.();
			slot.cleanup = run();
		});
	};

	// what the component shows now
	render(): ReactNode {
		for (let renders = 0; this.dirty; renders++) {
			if (100 <= renders) throw new Error("the component renders for ever");
			this.dirty = false;
			this.cursor = 0;
			this.shown = this.component();
			for (const effect of this.effects.splice(0)) effect();
		}
		return this.shown;
	}

	unmount(): void {
		for (const slot of this.slots) slot.cleanup?.();
	}
}

const shared = vi.hoisted(() => ({
	runtime: null as unknown,
	status: "idle",
	list: {} as Record<string, unknown[]>,
	// the background's answer to a connect
	connectAnswer: undefined as unknown,
	// and to a pick to hand to an open ur.io tab
	handOverAnswer: undefined as unknown,
}));

vi.mock("react", async (importOriginal) => {
	const hook =
		(name: Hook) =>
		(...args: unknown[]) =>
			((shared.runtime as HooksRuntime)[name] as (...args: unknown[]) => unknown)(...args);
	return {
		...(await importOriginal<Record<string, unknown>>()),
		useState: hook("useState"),
		useRef: hook("useRef"),
		useCallback: hook("useCallback"),
		useEffect: hook("useEffect"),
	};
});
vi.mock("react-router-dom", () => ({ useNavigate: () => () => {} }));
vi.mock("@/utils/ip-info", () => ({ fetchIpInfo: () => new Promise(() => {}) }));
vi.mock("@/utils/use-connection-manager", async () => {
	// loaded with the screen: loading it on the first connect takes longer than
	// `settle` waits
	const { ConnectionManager } = await import("../src/utils/connection-manager");
	const useConnectionManager = () => ({
		status: shared.status,
		error: null,
		outOfBalance: null,
		clientLimit: null,
		blocked: null,
		// what a connect asks the background for is the manager's own
		connect: async (location?: ConnectLocation) => {
			const callbacks = { onStatusChange: () => {}, onProxyChange: () => {}, onError: () => {} };
			return new ConnectionManager(callbacks).connect(location);
		},
		disconnect: async () => {},
		endSession: async () => {},
		reattach: async () => {},
		onProxyChange: () => {},
	});
	return { useConnectionManager };
});
const NICE = { name: "Nice", connect_location_id: { location_id: "nice" } };
const DEVICE = { name: "Synthetic device", connect_location_id: { client_id: "device-1" } };
const COLLECTION = { name: "Synthetic collection", provider_count: 7, connect_location_id: { location_group_id: "group-1" } };
const OTHER_COLLECTION = { name: "Other collection", provider_count: 9, connect_location_id: { location_group_id: "group-2" } };
vi.mock("@/utils/use-provider-list-enhanced", () => ({
	useProviderListEnhanced: () => ({
		query: "",
		setQuery: () => {},
		filteredLocations: shared.list,
		error: null,
		loading: false,
		retry: () => {},
	}),
}));
vi.mock("@/utils/use-network-retry", () => ({ useNetworkRetry: () => ({ reset: () => {} }) }));
vi.mock("@/utils/use-alerts-permission", () => ({
	useAlertsPermission: () => ({ permission: "unread", requesting: false, turnOn: () => {} }),
}));
vi.mock("@/utils/use-data-plan-alerts", () => ({
	useDataPlanAlerts: () => ({ lowData: null, proEnding: null }),
	useOutOfDataOffer: () => null,
	useDataPlanAlertsSetting: () => ({ setting: { value: null, saving: false, failed: false }, toggle: () => {} }),
}));
vi.mock("@/utils/use-hosted-proxies", () => ({
	useHostedProxies: () => ({
		view: NO_HOSTED_PROXIES_VIEW,
		settling: false,
		opened: false,
		closeGrace: () => {},
		skip: () => {},
		open: () => {},
		refused: () => {},
		pay: () => {},
		notPaid: () => {},
	}),
}));

// lets everything that was answered be heard
const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

// every element in what a component returned, and every text
function walk(node: ReactNode, elements: ReactElement[], texts: string[]): void {
	if (typeof node === "string") texts.push(node);
	else if (Array.isArray(node)) for (const child of node) walk(child as ReactNode, elements, texts);
	else if (isValidElement(node)) {
		elements.push(node);
		walk((node.props as { children?: ReactNode }).children, elements, texts);
	}
}

const position = (label: string) => ({ lat: 1, lon: 2, accuracy: 3, precision: "city", label, updatedAt: Date.now() });

describe("the connect screen", () => {
	let mock: ChromeMock;
	let runtime: HooksRuntime;
	let answer: () => void;
	let held: Promise<void>;
	// the locations the background was asked to connect at, null for best available
	let connectedAt: unknown[];
	// what the background was asked to hand to an open ur.io tab
	let handedOver: unknown[];
	// the answers asked for from now on wait for `answer`
	function hold(): void {
		held = new Promise<void>((resolve) => {
			answer = resolve;
		});
	}

	// loaded once ahead: on a busy machine its first load takes longer than
	// `settle` waits for a connect
	beforeAll(async () => {
		await import("../src/utils/connection-manager");
	});

	beforeEach(() => {
		mock = installChromeMock();
		shared.status = "idle";
		shared.list = { best_matches: [NICE] };
		shared.connectAnswer = undefined;
		shared.handOverAnswer = undefined;
		connectedAt = [];
		handedOver = [];
		mock.seedSignIn(networkToken({ network_id: "network-1", user_id: "user-1" }));
		hold();
		const local = mock.chrome.storage.local as unknown as { get: (key: string) => Promise<unknown> };
		const get = local.get;
		local.get = async (key) => {
			const stored = await get(key);
			await held;
			return stored;
		};
		const background = mock.chrome.runtime as unknown as { sendMessage: (m: { type?: string; location?: unknown; locationId?: unknown; name?: unknown }) => Promise<unknown> };
		background.sendMessage = async (request) => {
			let reply: unknown = request.type === GET_WEBRTC_PROTECTION ? { protection: "protected" } : undefined;
			if (request.type === "POPUP_CONNECT") {
				connectedAt.push(request.location);
				reply = shared.connectAnswer;
			}
			if (request.type === "CHANGE_LOCATION") {
				handedOver.push({ locationId: request.locationId, name: request.name });
				reply = shared.handOverAnswer;
			}
			await held;
			return reply;
		};
	});
	afterEach(() => runtime.unmount());

	async function open(): Promise<void> {
		const { ConnectScreen } = await import("../src/popup/components/ConnectScreen");
		runtime = new HooksRuntime(() => ConnectScreen({}) as ReactNode);
		shared.runtime = runtime;
		runtime.render();
		await settle();
	}
	async function answered(): Promise<void> {
		answer();
		await settle();
	}
	function tell(told: Record<string, unknown>): void {
		for (const listener of [...mock.onMessageListeners]) listener(told);
	}
	function store(key: string, newValue: unknown): void {
		mock.seedStorage({ [key]: newValue });
		for (const listener of [...mock.onStorageChangedListeners]) listener({ [key]: { newValue } }, "local");
	}

	function shown(): { elements: ReactElement[]; texts: string[] } {
		const elements: ReactElement[] = [];
		const texts: string[] = [];
		walk(runtime.render(), elements, texts);
		return { elements, texts };
	}
	// the props of the first element that has `props`
	const find = (props: Record<string, unknown>) =>
		shown().elements.find((element) =>
			Object.entries(props).every(([key, value]) => (element.props as Record<string, unknown>)[key] === value),
		)?.props as Record<string, unknown> | undefined;
	// the selected location's card, the one location that is not there to click
	const location = () =>
		shown().elements
			.map((element) => element.props as Record<string, unknown>)
			.find((props) => "locationKey" in props && !("onClick" in props))?.name;
	const syncs = () => find({ label: message("sync_device_location_with_provider") })?.enabled;
	const says = (text: string) => shown().texts.some((shownText) => shownText.includes(text));

	const storeLyon = () =>
		mock.seedStorage({
			selected_connect_location: JSON.stringify({ name: "Lyon", connect_location_id: { location_id: "lyon" } }),
		});

	const pressConnect = async () => {
		const button = shown().elements.find((element) => {
			const texts: string[] = [];
			walk(element, [], texts);
			return "onClick" in (element.props as object) && texts.join("") === message("connect");
		});
		(button?.props as { onClick: () => void }).onClick();
		await settle();
	};
	const pickBestAvailable = async () => {
		(find({ name: message("best_available_provider") })?.onClick as () => void)();
		await settle();
	};

	it("Connect goes to the location the popup shows", async () => {
		const paris = { name: "Paris", connect_location_id: { location_id: "paris" } };
		mock.seedStorage({ selected_connect_location: paris });
		await open();
		await answered();
		expect(location()).toBe("Paris");
		await pressConnect();
		expect(connectedAt).toEqual([paris]);
	});

	it("Connect goes to the best available provider once that was picked", async () => {
		storeLyon();
		await open();
		await answered();
		await pickBestAvailable();
		expect(location()).toBe(undefined);
		expect(connectedAt).toEqual([null]);
		await pressConnect();
		expect(connectedAt).toEqual([null, null]);
	});

	it("says that another location can be picked while none answers at the chosen one", async () => {
		shared.status = "waiting";
		storeLyon();
		await open();
		await answered();
		expect(says(message("extension_waiting_for_provider_held"))).toBe(true);
		expect(says(message("extension_waiting_pick_location"))).toBe(true);
		expect(connectedAt).toEqual([]);
		await pickBestAvailable();
		expect(connectedAt).toEqual([null]);
		expect(says(message("extension_waiting_pick_location"))).toBe(false);
	});

	// The browser restarted since the sign-in: a connect that needs the token is
	// refused until the person signs in again (utils/network-credential.ts).
	describe("without the token at hand", () => {
		const refusedConnect = (enabled: boolean) => ({
			success: false,
			code: "sign_in_required",
			error: "Sign in to the extension again, then try once more.",
			view: { enabled, control: enabled ? "ours" : "available", intent: enabled },
		});
		const pickDevice = async () => {
			(find({ name: "Synthetic device" })?.onClick as () => void)();
			await settle();
		};
		const storedPick = () => JSON.parse(mock.getStored("selected_connect_location") as string) as ConnectLocation;

		beforeEach(() => {
			mock.restartBrowser();
			shared.list = { devices: [DEVICE] };
			storeLyon();
		});

		it("a device that was picked stays picked, and Connect goes there after the sign-in", async () => {
			shared.connectAnswer = refusedConnect(false);
			await open();
			await answered();
			await pickDevice();
			expect(location()).toBe("Synthetic device");
			expect(storedPick()).toEqual(DEVICE);
			expect(connectedAt).toEqual([DEVICE]);

			// the sign-in screen takes this one's place, and leads back to it
			runtime.unmount();
			mock.seedSignIn(networkToken({ network_id: "network-1", user_id: "user-1" }));
			shared.connectAnswer = { success: true };
			await open();
			expect(location()).toBe("Synthetic device");
			expect(connectedAt).toEqual([DEVICE]);
			await pressConnect();
			expect(connectedAt).toEqual([DEVICE, DEVICE]);
		});

		it("a device picked while connected: the card goes back to where the browser is", async () => {
			shared.status = "connected";
			shared.connectAnswer = refusedConnect(true);
			await open();
			await answered();
			await pickDevice();
			expect(connectedAt).toEqual([DEVICE]);
			expect(location()).toBe("Lyon");
			expect(storedPick().name).toBe("Lyon");
		});

		it("while none answers at the chosen one: asks for the sign-in, which another location needs", async () => {
			shared.status = "waiting";
			await open();
			await answered();
			expect(says(message("extension_waiting_for_provider_held"))).toBe(true);
			expect(find({ text: message("extension_waiting_sign_in") })).toBeDefined();
			expect(says(message("extension_waiting_pick_location"))).toBe(false);
		});
	});

	it("shows what was stored when nothing changed", async () => {
		storeLyon();
		mock.seedStorage({ [STORAGE_KEY_GEO_ENABLED]: true, [STORAGE_KEY_GEO_POSITION]: position("Lyon, France") });
		await open();
		expect(location()).toBe(undefined);
		expect(syncs()).toBe(null);
		await answered();
		expect(location()).toBe("Lyon");
		expect(syncs()).toBe(true);
		expect(says("Lyon, France")).toBe(true);
	});

	it("shows the location the background stored", async () => {
		mock.seedStorage({
			selected_connect_location: { name: "Paris", connect_location_id: { location_id: "paris" } },
		});
		await open();
		await answered();
		expect(location()).toBe("Paris");
	});

	// the list the popup opens with, and has again once a search is cleared:
	// collections, and no device
	const listCollections = async () => {
		shared.list = { countries: [NICE], promoted: [OTHER_COLLECTION, COLLECTION] };
		// what is stored renders the screen, with that list
		store(STORAGE_KEY_GEO_ENABLED, true);
		await settle();
	};

	it("keeps showing the device that was picked when the list changes", async () => {
		mock.seedStorage({ selected_connect_location: JSON.stringify(DEVICE) });
		await open();
		await answered();
		await listCollections();
		expect(location()).toBe("Synthetic device");
		await pressConnect();
		expect(connectedAt).toEqual([DEVICE]);
	});

	it("shows the collection that was picked with the list's provider count", async () => {
		mock.seedStorage({ selected_connect_location: JSON.stringify({ ...COLLECTION, provider_count: 1 }) });
		await open();
		await answered();
		await listCollections();
		expect(location()).toBe("Synthetic collection");
		expect(find({ name: "Synthetic collection", providerCount: 7 })).toBeDefined();
	});

	it("shows the best available provider for a stored location it cannot read", async () => {
		mock.seedStorage({ selected_connect_location: "{" });
		await open();
		await answered();
		expect(find({ locationKey: "best-available-provider" })).toBeDefined();
		expect(syncs()).toBe(false);
	});

	it("keeps the location an app moved the device to", async () => {
		storeLyon();
		await open();
		tell({ type: "LOCATION_UPDATED", locationId: "paris", name: "Paris" });
		expect(location()).toBe("Paris");
		await answered();
		expect(location()).toBe("Paris");
	});

	for (const [what, picked, id] of [
		["place", NICE, "nice"],
		["device", DEVICE, '{"client_id":"device-1"}'],
		["collection", COLLECTION, '{"location_group_id":"group-1"}'],
	] as const) {
		it(`a ${what} picked while connected with a ur.io tab open goes to the tab with its id`, async () => {
			shared.status = "connected";
			shared.handOverAnswer = { success: true, delegated: true };
			shared.list = { best_matches: [picked] };
			storeLyon();
			await open();
			await answered();
			(find({ name: picked.name })?.onClick as () => void)();
			await settle();
			expect(handedOver).toEqual([{ locationId: id, name: picked.name }]);
			expect(connectedAt).toEqual([]);

			// the background tells the popup what it handed over
			tell({ type: "LOCATION_UPDATED", locationId: id, name: picked.name });
			expect(location()).toBe(picked.name);
		});
	}

	it("keeps the location the user picked", async () => {
		storeLyon();
		await open();
		(find({ name: "Nice" })?.onClick as () => void)();
		await settle();
		expect(location()).toBe("Nice");
		await answered();
		expect(location()).toBe("Nice");
	});

	it("keeps the location sync toggle as it was turned", async () => {
		mock.seedStorage({ [STORAGE_KEY_GEO_ENABLED]: true });
		await open();
		store(STORAGE_KEY_GEO_ENABLED, false);
		expect(syncs()).toBe(false);
		await answered();
		expect(syncs()).toBe(false);
	});

	it("keeps the newer position, and shows the toggle's answer", async () => {
		mock.seedStorage({ [STORAGE_KEY_GEO_ENABLED]: true, [STORAGE_KEY_GEO_POSITION]: position("Lyon, France") });
		await open();
		store(STORAGE_KEY_GEO_POSITION, position("Paris, France"));
		await answered();
		expect(syncs()).toBe(true);
		expect(says("Paris, France")).toBe(true);
		expect(says("Lyon, France")).toBe(false);
	});

	const turn = async () => {
		(find({ label: message("sync_device_location_with_provider") })?.onToggle as () => void)();
		await settle();
	};
	// the toggle is on, turning it off could not be saved, and what is stored is
	// being read again
	async function failToTurnOff(): Promise<void> {
		mock.seedStorage({ [STORAGE_KEY_GEO_ENABLED]: true, [STORAGE_KEY_GEO_POSITION]: position("Lyon, France") });
		await open();
		await answered();
		hold();
		const local = mock.chrome.storage.local as unknown as { set: (items: unknown) => Promise<void> };
		const set = local.set;
		local.set = () => Promise.reject(new Error("synthetic: storage refused"));
		await turn();
		local.set = set;
		expect(syncs()).toBe(true);
	}

	it("shows what is stored after a save that failed", async () => {
		await failToTurnOff();
		await answered();
		expect(syncs()).toBe(true);
		expect(says("Lyon, France")).toBe(true);
	});

	it("keeps a newer position after a save that failed", async () => {
		await failToTurnOff();
		store(STORAGE_KEY_GEO_POSITION, position("Paris, France"));
		await answered();
		expect(says("Paris, France")).toBe(true);
		expect(says("Lyon, France")).toBe(false);
	});

	it("keeps the toggle's newer state after a save that failed", async () => {
		await failToTurnOff();
		store(STORAGE_KEY_GEO_ENABLED, false);
		await answered();
		expect(syncs()).toBe(false);
	});

	it("keeps the toggle as it was turned again after a save that failed", async () => {
		await failToTurnOff();
		await turn();
		expect(syncs()).toBe(false);
		await answered();
		expect(syncs()).toBe(false);
	});

	it("keeps saying that another extension took the WebRTC setting", async () => {
		shared.status = "connected";
		await open();
		tell({ type: WEBRTC_PROTECTION_CHANGED, protection: "other_extension" });
		expect(says(message("extension_webrtc_other_extension"))).toBe(true);
		await answered();
		expect(says(message("extension_webrtc_other_extension"))).toBe(true);
	});
});
