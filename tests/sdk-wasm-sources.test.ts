// scripts/sync-sdk.js rebuilds the sdk's wasm when any source it is compiled
// from has changed: the sdk's, or a module's that sdk/js/go.mod takes from a
// checkout beside it. Until 2026-12-23 it looked at the times of the sdk's own
// files alone, so a new connect or quic-go with an unchanged sdk left the
// extension on the wasm of the old one.
//
// Each case runs the script on a small tree of real Go modules, listed by the
// real `go`; `make` is a stand-in that writes a wasm and counts its runs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts");
const syncSource = fs.readFileSync(path.join(SCRIPTS, "sync-sdk.js"), "utf8");
const SYMBOLS: string[] = JSON.parse(/const REQUIRED_SYMBOLS = (\[[^\]]*\]);/.exec(syncSource)![1]);

// a case starts node and go several times
const TIMEOUT_MILLIS = 120_000;
const HOUR_MILLIS = 3_600_000;

const goMod = (name: string, needs: Record<string, string> = {}) =>
	[
		`module example.test/${name}`,
		"go 1.21",
		...Object.entries(needs).flatMap(([need, dir]) => [
			`require example.test/${need} v0.0.0`,
			`replace example.test/${need} => ${dir}`,
		]),
	].join("\n\n") + "\n";

// The modules as they lie beside the extension: sdk/js compiles the sdk, the
// sdk connect, and connect alone quic-go.
const TREE = {
	"sdk/js/go.mod": goMod("js", { sdk: "..", connect: "../../connect", quicgo: "../../quic-go" }),
	"sdk/js/go.sum": "",
	"sdk/js/Makefile": "build_wasm:\n",
	"sdk/js/main.go": 'package main\n\nimport "example.test/sdk"\n\nfunc main() { sdk.Run() }\n',
	"sdk/js/src/index.ts": "export {};\n",
	"sdk/js/node_modules/@types/react/index.d.ts": "",
	"sdk/go.mod": goMod("sdk", { connect: "../connect", quicgo: "../quic-go" }),
	"sdk/sdk.go":
		'package sdk\n\nimport (\n\t_ "embed"\n\n\t"example.test/connect"\n)\n\n//go:embed license.yml\nvar License string\n\nfunc Run() { connect.Dial() }\n',
	"sdk/license.yml": "- name: one\n",
	"connect/go.mod": goMod("connect", { quicgo: "../quic-go" }),
	"connect/connect.go": 'package connect\n\nimport "example.test/quicgo"\n\nfunc Dial() { quicgo.Open() }\n',
	"connect/connect_test.go": "package connect\n",
	"connect/connect_linux.go": "package connect\n",
	"quic-go/go.mod": goMod("quicgo"),
	"quic-go/quic.go": "package quicgo\n\nfunc Open() {}\n",
};

// The tree, with the wasm that a first run of the script built.
function builtTree() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ur-sdk-wasm-sources-")));
	onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	const at = (name: string) => path.join(root, name);
	const write = (name: string, text: string, mode?: number) => {
		fs.mkdirSync(path.dirname(at(name)), { recursive: true });
		fs.writeFileSync(at(name), text, { mode });
	};
	for (const [name, text] of Object.entries(TREE)) write(name, text);
	write("extension/package.json", '{ "type": "module" }\n');
	for (const name of ["sync-sdk.js", "sdk-wasm-sources.js"]) {
		if (fs.existsSync(path.join(SCRIPTS, name))) {
			write(`extension/scripts/${name}`, fs.readFileSync(path.join(SCRIPTS, name), "utf8"));
		}
	}
	// each run leaves another wasm, as a build of other sources would
	write(
		"bin/make",
		`#!/bin/sh
echo run >> "${at("make-runs")}"
[ ! -e "${at("make-fails")}" ] || exit 7
mkdir -p wasm
echo '${SYMBOLS.join(" ")}' "$(wc -l < "${at("make-runs")}")" > wasm/sdk.wasm
echo '// glue' > wasm/wasm_exec.js
`,
		0o755,
	);

	const toolPath = `${at("bin")}:${process.env.PATH}:/usr/local/go/bin`;
	const builds = () => (fs.existsSync(at("make-runs")) ? fs.readFileSync(at("make-runs"), "utf8").trim().split("\n").length : 0);
	const run = (switches: Record<string, string> = {}) => {
		const env = { ...process.env };
		delete env.UR_SKIP_SDK_BUILD;
		delete env.UR_FORCE_SDK_BUILD;
		delete env.WARP_VERSION;
		const before = builds();
		const result = spawnSync(process.execPath, [at("extension/scripts/sync-sdk.js")], {
			encoding: "utf8",
			env: {
				...env,
				PATH: toolPath,
				GOWORK: "off",
				GOFLAGS: "",
				GOPROXY: "off",
				GOTOOLCHAIN: "local",
				...switches,
			},
		});
		return { status: result.status, built: builds() - before, output: `${result.stdout}${result.stderr}` };
	};
	const sync = (switches?: Record<string, string>) => {
		const result = run(switches);
		expect(result.status, result.output).toBe(0);
		return result;
	};
	const setTime = (name: string, millis: number) => fs.utimesSync(at(name), new Date(millis), new Date(millis));
	// the file with other content and a time an hour older than the wasm's, as a
	// checkout can leave it
	const change = (name: string, text: string) => {
		write(name, text);
		setTime(name, fs.statSync(at("sdk/js/wasm/sdk.wasm")).mtimeMs - HOUR_MILLIS);
	};
	const wasm = () => fs.readFileSync(at("sdk/js/wasm/sdk.wasm"), "utf8");

	expect(sync().built, "a tree without a wasm builds one").toBe(1);
	return { at, path: toolPath, write, change, setTime, run, sync, wasm };
}

describe("the sdk's wasm, before a build of the extension", { timeout: TIMEOUT_MILLIS }, () => {
	it("is rebuilt for a new connect with an unchanged sdk", () => {
		const tree = builtTree();
		const before = tree.wasm();
		// as a pull leaves it: newer than the wasm
		tree.write("connect/connect.go", TREE["connect/connect.go"].replace("quicgo.Open()", "quicgo.Open(); quicgo.Open()"));
		tree.setTime("connect/connect.go", Date.now() + HOUR_MILLIS);
		const { built, output } = tree.sync();
		expect(built, `the extension kept the wasm of the old connect:\n${output}`).toBe(1);
		expect(output).toContain("built before a change in example.test/connect)");
		expect(tree.wasm()).not.toBe(before);
		expect(tree.sync().built, "and once").toBe(0);
	});

	it("is rebuilt for a new quic-go, which only connect uses", () => {
		const tree = builtTree();
		tree.write("quic-go/quic.go", "package quicgo\n\nfunc Open() { println() }\n");
		tree.setTime("quic-go/quic.go", Date.now() + HOUR_MILLIS);
		const { built, output } = tree.sync();
		expect(built, `the extension kept the wasm of the old quic-go:\n${output}`).toBe(1);
		expect(output).toContain("built before a change in example.test/quicgo)");
	});

	it.each([
		["a sdk source", "sdk/sdk.go", TREE["sdk/sdk.go"].replace("connect.Dial()", "connect.Dial(); connect.Dial()")],
		["a file the sdk embeds", "sdk/license.yml", "- name: two\n"],
		["a new file of connect's", "connect/more.go", "package connect\n\nfunc More() {}\n"],
		["connect's go.mod", "connect/go.mod", `${TREE["connect/go.mod"]}\n// another version\n`],
		["the wasm's go.mod", "sdk/js/go.mod", `${TREE["sdk/js/go.mod"]}\n// another version\n`],
		["the wasm's go.sum", "sdk/js/go.sum", `example.test/other v1.0.0 h1:${"A".repeat(43)}=\n`],
		["the build's recipe", "sdk/js/Makefile", "build_wasm:\n\ttrue\n"],
	])("is rebuilt for a change in %s, whatever its time", (_, name, text) => {
		const tree = builtTree();
		tree.change(name, text);
		expect(tree.sync().built).toBe(1);
		expect(tree.sync().built, "and once").toBe(0);
	});

	it("is kept while its sources are the same, whatever their times", () => {
		const tree = builtTree();
		for (const name of Object.keys(TREE)) tree.setTime(name, Date.now() + HOUR_MILLIS);
		expect(tree.sync().built).toBe(0);
		// what the wasm is not compiled from
		tree.write("connect/connect_test.go", "package connect\n\nvar tested = true\n");
		tree.write("connect/connect_linux.go", "package connect\n\nvar linux = true\n");
		expect(tree.sync().built).toBe(0);
	});

	it("is rebuilt when another build put its own in place", () => {
		const tree = builtTree();
		tree.write("sdk/js/wasm/sdk.wasm", `${SYMBOLS.join(" ")} of an unknown build`);
		expect(tree.sync().built).toBe(1);
		expect(tree.wasm()).not.toContain("unknown build");
	});

	it("is rebuilt when the glue beside it is gone, or of another build", () => {
		const tree = builtTree();
		fs.rmSync(tree.at("sdk/js/wasm/wasm_exec.js"));
		expect(tree.sync().built).toBe(1);
		tree.write("sdk/js/wasm/wasm_exec.js", "// glue of another Go\n");
		expect(tree.sync().built).toBe(1);
		expect(tree.sync().built, "and once").toBe(0);
	});

	it("is built once when Go completes go.sum while it lists the sources", () => {
		const tree = builtTree();
		const go = spawnSync("sh", ["-c", "command -v go"], { encoding: "utf8", env: { PATH: tree.path } }).stdout.trim();
		tree.write(
			"bin/go",
			`#!/bin/sh
[ "$1" != list ] || grep -q other go.sum || echo 'example.test/other v1.0.0 h1:${"A".repeat(43)}=' >> go.sum
exec "${go}" "$@"
`,
			0o755,
		);
		expect(tree.sync().built).toBe(1);
		expect(tree.sync().built, "and once").toBe(0);
	});

	it("is kept for a release's version, which is no source", () => {
		expect(builtTree().sync({ WARP_VERSION: "2026.1.2+3" }).built).toBe(0);
	});

	it("stops the extension's build when its own fails, with an older one there, and is tried again", () => {
		const tree = builtTree();
		tree.change("connect/connect.go", `${TREE["connect/connect.go"]}\nfunc More() {}\n`);
		tree.write("make-fails", "");
		for (const attempt of ["first", "second"]) {
			const { status, built, output } = tree.run();
			expect(built, `the ${attempt} run did not try to build:\n${output}`).toBe(1);
			expect(status, `the ${attempt} run went on with the older wasm:\n${output}`).not.toBe(0);
			expect(output).toContain("the sdk wasm build failed");
		}
		fs.rmSync(tree.at("make-fails"));
		expect(tree.sync().built).toBe(1);
	});

	it("is built, never taken for unchanged, when Go cannot list its sources", () => {
		const tree = builtTree();
		tree.change("connect/connect.go", 'package connect\n\nimport "example.test/nowhere"\n\nfunc Dial() { nowhere.Go() }\n');
		tree.write("make-fails", "");
		const { status, built, output } = tree.run();
		expect(built, output).toBe(1);
		expect(status).not.toBe(0);
		expect(output).toContain("example.test/nowhere");
	});

	it("is used as it is with UR_SKIP_SDK_BUILD, which says so, and built with UR_FORCE_SDK_BUILD", () => {
		const tree = builtTree();
		tree.change("connect/connect.go", `${TREE["connect/connect.go"]}\nfunc More() {}\n`);
		const skipped = tree.sync({ UR_SKIP_SDK_BUILD: "1" });
		expect(skipped.built).toBe(0);
		expect(skipped.output).toContain("using the sdk wasm as it is");
		expect(tree.sync().built, "a skipped build is not taken for one").toBe(1);
		expect(tree.sync({ UR_FORCE_SDK_BUILD: "1" }).built).toBe(1);
	});
});
