/**
 * Vibe availability (src/server/vibe-config.ts): the twin of the
 * claude-code config seam, extended with the version gate (the catalog
 * spec: vibe rows appear only when the binary meets the minimum) and the
 * platform gate (agent-socket does not exist on Windows).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-vibe-config-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
const { SETTINGS_FILE } = await import("../config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { refreshVibeInstallation, vibeAvailable, vibeEnabled, vibeInstallation, vibePlatformSupported } = await import("../src/server/vibe-config.ts");

function enabled(t: TestContext) {
	const previous = readSettings();
	t.after(() => {
		if (previous) writeSettings(previous); else rmSync(SETTINGS_FILE, { force: true });
	});
	writeSettings({ version: 1, vibe: { enabled: true } });
}

// FIRST on purpose: the module cache starts unprobed, and this pins the
// fail-closed default. Later tests overwrite the cache via refresh.
test("an unprobed binary fails closed: unavailable, version-unchecked", (t) => {
	enabled(t);
	assert.equal(vibeEnabled(), true);
	assert.equal(vibeInstallation().state, "version-unchecked");
	assert.equal(vibeAvailable(), false);
});

test("not-found stays unavailable even when enabled", async (t) => {
	enabled(t);
	const status = await refreshVibeInstallation(() => null, async () => { throw new Error("must not run"); });
	assert.deepEqual(status, { state: "not-found", version: null, minimumVersion: "3.2.3" });
	assert.equal(vibeAvailable(), false);
});

test("a too-old binary reads update-required and stays unavailable", async (t) => {
	enabled(t);
	const status = await refreshVibeInstallation(() => "/fake/vibe", async () => "vibe 3.2.2");
	assert.deepEqual(status, { state: "update-required", version: "3.2.2", minimumVersion: "3.2.3" });
	assert.equal(vibeAvailable(), false);
});

test("a probe failure fails closed as version-unchecked", async (t) => {
	enabled(t);
	const status = await refreshVibeInstallation(() => "/fake/vibe", async () => { throw new Error("timeout /private/path"); });
	assert.deepEqual(status, { state: "version-unchecked", version: null, minimumVersion: "3.2.3" });
	assert.equal(vibeAvailable(), false);
});

test("a meeting binary makes the provider available while enabled", async (t) => {
	enabled(t);
	const status = await refreshVibeInstallation(() => "/fake/vibe", async () => "vibe 3.2.3");
	assert.deepEqual(status, { state: "meets-minimum", version: "3.2.3", minimumVersion: "3.2.3" });
	assert.equal(vibeAvailable(), true);
});

test("availability drops as soon as the opt-in is off, without re-probing", async (t) => {
	enabled(t);
	await refreshVibeInstallation(() => "/fake/vibe", async () => "vibe 3.2.3");
	writeSettings({ version: 1 });
	assert.equal(vibeEnabled(), false);
	assert.equal(vibeAvailable(), false);
});

test("Windows is gated off even with the opt-in on and a meeting binary", async (t) => {
	enabled(t);
	await refreshVibeInstallation(() => "/fake/vibe", async () => "vibe 3.2.3");
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32" });
	t.after(() => {
		if (platform) Object.defineProperty(process, "platform", platform);
	});
	assert.equal(vibePlatformSupported(), false);
	assert.equal(vibeAvailable(), false);
});
