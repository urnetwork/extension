// @ts-nocheck
// What the sdk's wasm is compiled from, for sync-sdk.js to tell whether the
// wasm in ../sdk/js/wasm is the one the checkouts beside this one give now.
//
// Go is asked for the packages the build compiles, with the build's own target,
// so nothing here names a repository: a module that sdk/js/go.mod replaces with
// a checkout (connect, quic-go, …) counts from the moment it does. The files are
// compared by content, never by time: a checkout or a pull gives a file any
// time, older than the wasm or newer.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileDigest = (file) => (fs.existsSync(file) ? sha256(fs.readFileSync(file)) : "missing");

// sdk/js/Makefile's build_wasm: its PATH and its target
function goEnvironment() {
	const { env } = process;
	const toolPath = [env.PATH, "/usr/local/go/bin", env.HOME && path.join(env.HOME, "go/bin")];
	return { ...env, PATH: toolPath.filter(Boolean).join(path.delimiter), CGO_ENABLED: "0", GOOS: "js", GOARCH: "wasm" };
}

// `go list -json` prints one object after another, each ending in a line "}"
const jsonObjects = (text) =>
	text
		.split(/^\}$/m)
		.filter((part) => part.trim())
		.map((part) => JSON.parse(`${part}}`));

// { <name>: <digest> }: each module built from a checkout, by its path, with
// its go.mod and every file of its the build compiles or embeds; sdk/js's go.sum
// and Makefile; the workspace file, when one is in use; and the Go version, which
// the wasm's glue is paired with. The versions of the modules from Go's cache
// are in the go.mod files. WARP_VERSION, which the Makefile links in as the sdk's
// version, is left out on purpose: only the release sets it, and it builds the
// wasm itself (UR_SKIP_SDK_BUILD). Throws when Go cannot list the build.
export function sdkWasmSources(sdkJs) {
	const go = (...args) =>
		execFileSync("go", args, {
			cwd: sdkJs,
			env: goEnvironment(),
			encoding: "utf8",
			maxBuffer: 1 << 28,
			stdio: ["ignore", "pipe", "pipe"],
		});
	const { GOVERSION, GOWORK } = JSON.parse(go("env", "-json", "GOVERSION", "GOWORK"));
	const sources = { "go version": GOVERSION, Makefile: fileDigest(path.join(sdkJs, "Makefile")) };
	if (GOWORK && GOWORK !== "off") sources["go.work"] = fileDigest(GOWORK);

	const moduleFiles = new Map();
	const listed = go("list", "-deps", "-json=ImportPath,Dir,Standard,Module,GoFiles,SFiles,HFiles,EmbedFiles", ".");
	for (const pkg of jsonObjects(listed)) {
		const { Module: module } = pkg;
		// the toolchain's own packages, and modules from Go's cache, which their
		// version fixes
		if (pkg.Standard || !module || (module.Replace ? module.Replace.Version : module.Version)) continue;
		if (!moduleFiles.has(module.Path)) moduleFiles.set(module.Path, [`go.mod ${fileDigest(module.GoMod)}`]);
		for (const name of [pkg.GoFiles, pkg.SFiles, pkg.HFiles, pkg.EmbedFiles].flatMap((names) => names || [])) {
			moduleFiles.get(module.Path).push(`${pkg.ImportPath}/${name} ${fileDigest(path.join(pkg.Dir, name))}`);
		}
	}
	for (const [modulePath, files] of moduleFiles) sources[modulePath] = sha256(files.sort().join("\n"));
	// after the listing, which can complete it (GOFLAGS=-mod=mod)
	sources["go.sum"] = fileDigest(path.join(sdkJs, "go.sum"));
	return sources;
}

// What the build leaves in sdk/js/wasm: the wasm and the glue it is paired with
const builtDigests = (wasmDir) => ["sdk.wasm", "wasm_exec.js"].map((name) => fileDigest(path.join(wasmDir, name)));

// The record of a finished build: what it left, and what that was built from. It
// names the files by content, so it says nothing of a wasm that another build put
// in their place.
export function writeSdkWasmRecord(recordPath, wasmDir, sources) {
	fs.writeFileSync(recordPath, `${JSON.stringify({ built: builtDigests(wasmDir), sources }, null, 2)}\n`);
}

// Why the wasm is not the one these sources give, in words for the build's log;
// null when it is.
export function sdkWasmStaleReason(recordPath, wasmDir, sources) {
	const built = builtDigests(wasmDir);
	if (built.includes("missing")) return "missing";
	let record;
	try {
		record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
	} catch {
		return "no record of what it was built from";
	}
	if (String(record.built) !== String(built)) return "not the one this checkout built";
	const names = [...new Set([...Object.keys(record.sources), ...Object.keys(sources)])];
	const changed = names.filter((name) => record.sources[name] !== sources[name]).sort();
	return changed.length ? `built before a change in ${changed.join(", ")}` : null;
}
