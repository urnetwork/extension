// @ts-nocheck
// Make sure the sibling sdk checkout's wasm is built and current before a
// build or dev server copies it into the extension (vite.config.ts copies
// ../sdk/js/wasm/* to wasm/).
//
// The extension consumes the URnetwork JS SDK from the sibling checkout
// (../sdk/js, see sdk-source.ts) — its TS source through vite/tsconfig/vitest
// aliases, and its wasm from here. The TS needs no build; the wasm does, and
// it is a gitignored build artifact of the sdk, so this script:
//   1. builds it (`make -C ../sdk/js build_wasm`) when it is missing or not
//      what the checkouts beside this one give now: the sdk, connect, quic-go
//      and every other module the build takes from a checkout, by content
//      (sdk-wasm-sources.js). A build that fails stops the extension's: an
//      older wasm never stands in for it
//   2. fails the build when the wasm lacks an export the popup calls, so an
//      sdk too old for the popup fails here instead of in a user's browser
//
// Env (the same switches as mmm/ur.io's sync-sdk.mjs):
//   UR_SKIP_SDK_BUILD=1   never invoke the Go toolchain: use the existing wasm,
//                         whatever it was built from (fail if there is none).
//                         The release pipeline sets this: it built the wasm
//                         itself in the same run (build/all/run.sh, sdk/js make
//                         package).
//   UR_FORCE_SDK_BUILD=1  always rebuild the wasm
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sdkWasmSources, sdkWasmStaleReason, writeSdkWasmRecord } from "./sdk-wasm-sources.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SDK_JS = path.resolve(__dirname, "../../sdk/js");
const WASM = path.join(SDK_JS, "wasm", "sdk.wasm");
const WASM_EXEC = path.join(SDK_JS, "wasm", "wasm_exec.js");
// What the wasm was built from (gitignored). Here rather than beside the wasm:
// the build copies that whole folder into the extension (vite.config.ts).
const WASM_RECORD = path.resolve(__dirname, "..", ".sdk-wasm-sources.json");

// URnetworkGetLicenses: the Licenses screen (utils/licenses.ts)
// URnetworkFilteredLocationsFromResult: the location list (utils/locations.ts)
const REQUIRED_SYMBOLS = ["URnetworkGetLicenses", "URnetworkFilteredLocationsFromResult"];

function fail(message) {
	console.error(`[sync-sdk] ${message}`);
	process.exit(1);
}

if (!fs.existsSync(path.join(SDK_JS, "src", "index.ts"))) {
	fail(
		`the sdk is not checked out at ${SDK_JS}.\n` +
			"The extension builds against the sdk beside it (~/urnetwork/sdk); clone it there.",
	);
}

// tsconfig.sdk.json type-checks the sdk source against the sdk's own dev
// types (react), installed by `npm ci` in sdk/js (`make -C ../sdk/js build`)
if (!fs.existsSync(path.join(SDK_JS, "node_modules", "@types", "react"))) {
	fail(`the sdk's dev dependencies are not installed; run \`npm ci --prefix ${SDK_JS}\` first.`);
}

const haveWasm = fs.existsSync(WASM) && fs.existsSync(WASM_EXEC);

if (process.env.UR_SKIP_SDK_BUILD === "1") {
	if (!haveWasm) {
		fail(`no sdk wasm at ${WASM} and UR_SKIP_SDK_BUILD=1 — run \`make -C ${SDK_JS} build_wasm\` first.`);
	}
	console.warn("[sync-sdk] UR_SKIP_SDK_BUILD=1: using the sdk wasm as it is, whatever it was built from");
} else {
	// read before the build, so that a source changed during it counts as changed
	let sources = null;
	let why = "Go cannot list its sources";
	try {
		sources = sdkWasmSources(SDK_JS);
		why = haveWasm ? sdkWasmStaleReason(WASM_RECORD, WASM, sources) : "missing";
	} catch (error) {
		// the build below fails for the same reason, and says it in full
		console.warn(`[sync-sdk] ${String(error.stderr || error.message).trim()}`);
	}
	if (process.env.UR_FORCE_SDK_BUILD === "1") why = "forced";
	if (why) {
		console.log(`[sync-sdk] building the sdk wasm (${why}): make -C ${SDK_JS} build_wasm`);
		try {
			execFileSync("make", ["build_wasm"], { cwd: SDK_JS, stdio: "inherit" });
		} catch {
			fail(
				"the sdk wasm build failed. It needs the Go toolchain (GOOS=js GOARCH=wasm); with a wasm\n" +
					"built elsewhere, run again with UR_SKIP_SDK_BUILD=1.",
			);
		}
		if (sources) writeSdkWasmRecord(WASM_RECORD, WASM, sources);
	}
}

const bytes = fs.readFileSync(WASM);
for (const symbol of REQUIRED_SYMBOLS) {
	if (!bytes.includes(Buffer.from(symbol, "utf8"))) {
		fail(`the sdk wasm does not export ${symbol}; rebuild it: make -C ${SDK_JS} build_wasm`);
	}
}
console.log(
	`[sync-sdk] sdk wasm ${(bytes.length / (1024 * 1024)).toFixed(1)} MB at ${path.relative(process.cwd(), WASM)} (${REQUIRED_SYMBOLS.join(" + ")} ✓)`,
);
