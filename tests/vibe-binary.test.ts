/**
 * Vibe binary lookup and version probe (src/agent/vibe/binary.ts +
 * src/agent/vibe/installation.ts).
 *
 * Discovery follows the claude-code twin: PATH first, then the known install
 * dirs (uv/pipx's ~/.local/bin, /usr/local/bin). The version probe parses
 * `vibe --version` ("vibe 3.2.3") against the 3.2.3 minimum contract.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";

import { getVibeBinary, resolveVibeBinary } from "../src/agent/vibe/binary.ts";
import { inspectVibeInstallation } from "../src/agent/vibe/installation.ts";

const HOME = "/home/u";

function resolveWith(executables: string[], env: Record<string, string> = {}, platform: NodeJS.Platform = "linux", homeDir = HOME) {
	const found = new Set(executables);
	return resolveVibeBinary({ env, platform, homeDir, isExecutable: (p) => found.has(p) });
}

test("prefers PATH hit", () => {
	const binary = resolveWith(["/usr/bin/vibe", `${HOME}/.local/bin/vibe`], { PATH: "/opt/x:/usr/bin" });
	assert.equal(binary, "/usr/bin/vibe");
});

test("falls back to ~/.local/bin (uv/pipx) when PATH misses", () => {
	const binary = resolveWith([`${HOME}/.local/bin/vibe`, "/usr/local/bin/vibe"], { PATH: "/usr/bin" });
	assert.equal(binary, `${HOME}/.local/bin/vibe`);
});

test("checks ~/.local/bin then /usr/local/bin in that order", () => {
	const all = [`${HOME}/.local/bin/vibe`, "/usr/local/bin/vibe"];
	for (let i = 0; i < all.length; i++) {
		assert.equal(resolveWith(all.slice(i), { PATH: "" }), all[i]);
	}
});

test("windows discovery resolves vibe.exe for the future port", () => {
	const winHome = "C:\\Users\\u";
	const env = { PATH: "C:\\tools;C:\\bin" };
	assert.equal(resolveWith(["C:\\bin\\vibe.exe"], env, "win32", winHome), "C:\\bin\\vibe.exe");
	assert.equal(resolveWith([`${winHome}\\.local\\bin\\vibe.exe`], { PATH: "C:\\bin" }, "win32", winHome), `${winHome}\\.local\\bin\\vibe.exe`);
	assert.equal(resolveWith(["C:\\bin\\vibe.cmd"], env, "win32", winHome), null);
});

test("relative Windows PATH entries are fixed to an absolute discovery identity", () => {
	assert.equal(resolveVibeBinary({ env: { PATH: ".\\bin" }, platform: "win32", homeDir: "C:\\Users\\u", cwd: "C:\\server",
		isExecutable: (candidate) => candidate === "C:\\server\\bin\\vibe.exe",
	}), "C:\\server\\bin\\vibe.exe");
});

test("returns null when every location misses", () => {
	assert.equal(resolveWith([], { PATH: "/usr/bin:/bin" }), null);
});

test("getVibeBinary finds a fixture binary on the real search path", (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), "vibe-binary-"));
	// Never executed: only discovery observes this marker.
	writeFileSync(join(dir, "vibe"), "", { mode: 0o755 });
	chmodSync(join(dir, "vibe"), 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${path ?? ""}`;
	t.after(() => {
		if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
		rmSync(dir, { recursive: true, force: true });
	});
	assert.equal(getVibeBinary(), join(dir, "vibe"));
});

test("missing installation does not execute a command", async () => {
	assert.deepEqual(await inspectVibeInstallation(() => null, async () => { throw new Error("must not run"); }), {
		state: "not-found", version: null, minimumVersion: "3.2.3",
	});
});

for (const [output, state, version] of [
	["vibe 3.2.3\n", "meets-minimum", "3.2.3"],
	["vibe 3.2.3", "meets-minimum", "3.2.3"],
	["3.2.3", "meets-minimum", "3.2.3"],
	["vibe 3.3.0", "meets-minimum", "3.3.0"],
	["vibe 4.0.0", "meets-minimum", "4.0.0"],
	["vibe 3.2.2", "update-required", "3.2.2"],
	["vibe 3.1.9", "update-required", "3.1.9"],
	["vibe 3.2.4.1", "meets-minimum", "3.2.4"],
	["vibe 3.2.2.9999", "update-required", "3.2.2"],
	["unexpected output containing private details", "version-unchecked", null],
	["vibe 3.2.3-preview", "version-unchecked", null],
	["vibe\n3.2.3", "version-unchecked", null],
	["vibe 3.2.3 (unexpected output)", "version-unchecked", null],
	["99999999999999999999999999.1.1", "version-unchecked", null],
] as const) test(`version output ${JSON.stringify(output)} gives ${state}`, async () => {
	const status = await inspectVibeInstallation(() => "/fake/vibe", async (path) => { assert.equal(path, "/fake/vibe"); return output; });
	assert.deepEqual(status, { state, version, minimumVersion: "3.2.3" });
});

test("probe failures expose neither raw errors nor binary paths", async () => {
	const status = await inspectVibeInstallation(() => "/fake/vibe", async () => { throw new Error("timeout /private/path secret-token"); });
	assert.deepEqual(status, { state: "version-unchecked", version: null, minimumVersion: "3.2.3" });
});
