/**
 * Vibe opt-in (src/core/settings.ts + src/server/settings-body.ts).
 *
 * Task 1.2 covers the settings seam: strict parse, lenient sanitize, and the
 * PUT round-trip (default off, enable persists). Availability and catalog
 * tests join this suite with the vibe-config and model-catalog tasks.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-vibe-opt-in-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
const { SETTINGS_FILE } = await import("../config.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { parseVibeSettingsBody } = await import("../src/server/settings-body.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { VIBE_PROVIDER } = await import("../src/core/contracts/vibe.ts");
const { catalogContextLimits, catalogProviders, modelCatalog } = await import("../src/server/model-catalog.ts");
const { refreshVibeInstallation, vibeAvailable } = await import("../src/server/vibe-config.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { piEngineForSpec, piModels } = await import("../src/agent/models.ts");

async function save(body: unknown) {
	return PUT(new Request("http://test/api/settings/vibe", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		{ params: Promise.resolve({ section: "vibe" }) });
}

test("opt-in parses strictly and malformed stored values never enable the CLI", () => {
	assert.deepEqual(parseVibeSettingsBody({}), { ok: true, settings: {} });
	assert.deepEqual(parseVibeSettingsBody({ enabled: true, ignored: true }), { ok: true, settings: { enabled: true } });
	assert.deepEqual(parseVibeSettingsBody({ enabled: false }), { ok: true, settings: { enabled: false } });
	for (const raw of [true, null, [], "on", { enabled: "true" }, { enabled: 1 }]) assert.equal(parseVibeSettingsBody(raw).ok, false);
	for (const raw of [null, [], true, "on", { enabled: "true" }, { enabled: 1 }]) {
		assert.notEqual(sanitizeUserSettings({ version: 1, vibe: raw })?.vibe?.enabled, true);
	}
	assert.equal(sanitizeUserSettings({ version: 1 })?.vibe, undefined);
});

test("default off; section writes toggle the record while preserving unrelated settings", async (t) => {
	const previous = readSettings();
	t.after(() => {
		if (previous) writeSettings(previous); else rmSync(SETTINGS_FILE, { force: true });
	});
	const models = { strong: { model: { provider: "openai", id: "gpt-5" } } };
	writeSettings({ version: 1, models, graph: { enabled: false }, futureSection: { keep: 1 } });
	assert.notEqual(readSettings()?.vibe?.enabled, true);
	assert.equal((await save({ enabled: true })).status, 200);
	assert.deepEqual(readSettings()?.vibe, { enabled: true });
	assert.equal((await save({ enabled: false })).status, 200);
	assert.deepEqual(readSettings()?.vibe, { enabled: false });
	assert.equal((await save({ enabled: "true" })).status, 400);
	assert.equal(readSettings()?.vibe?.enabled, false);
	assert.equal((await save({})).status, 200);
	assert.deepEqual(readSettings()?.vibe, {});
	assert.deepEqual(readSettings()?.models, models);
	assert.deepEqual(readSettings()?.graph, { enabled: false });
	assert.deepEqual(readSettings()?.futureSection, { keep: 1 });
});

// ─── Catalog rows and provider registration (task 3.2) ───────────────────────

/** The claude-code catalog idiom (withClaudeInstalled) minus the real
 * binary: the version probe is injectable, so a fake path + canned
 * version stand in for an installation. Restores the record after. */
async function withVibe(t: TestContext, enabled: boolean, version = "vibe 3.2.3") {
	const previous = readSettings();
	t.after(() => {
		if (previous) writeSettings(previous);
		else rmSync(SETTINGS_FILE, { force: true });
	});
	writeSettings({ ...(previous ?? { version: 1 }), vibe: { enabled } });
	return refreshVibeInstallation(() => "/fake/vibe", async () => version);
}

// FIRST among the catalog tests on purpose: the module cache starts
// unprobed, and this pins the fail-closed catalog gate (no binary probed,
// no rows — even with the opt-in on).
test("an enabled but unprobed CLI federates no rows", async (t) => {
	const previous = readSettings();
	t.after(() => {
		if (previous) writeSettings(previous);
		else rmSync(SETTINGS_FILE, { force: true });
	});
	writeSettings({ ...(previous ?? { version: 1 }), vibe: { enabled: true } });
	assert.equal(vibeAvailable(), false);
	assert.equal(catalogProviders().find((p) => p.id === VIBE_PROVIDER)?.keyPresent, false);
	assert.equal(modelCatalog().models.some((m) => m.provider === VIBE_PROVIDER), false);
});

test("rows appear when enabled and the binary meets the minimum", async (t) => {
	await withVibe(t, true);
	assert.equal(vibeAvailable(), true);
	assert.deepEqual(catalogProviders().find((p) => p.id === VIBE_PROVIDER), { id: VIBE_PROVIDER, envVar: "", keyPresent: true });

	const rows = modelCatalog().models.filter((m) => m.provider === VIBE_PROVIDER);
	assert.deepEqual(rows.map((m) => m.id), [
		"deepseek-v4-1-flash-1017",
		"mistral-large-4-0",
		"mistral-medium-latest",
		"zai-glm-5-3",
		"zai-glm-5-3-flash",
		"zai-glm-5-3-flash-vibe-free",
	]);

	const large = rows.find((m) => m.id === "mistral-large-4-0")!;
	assert.equal(large.name, "Mistral Large 4");
	assert.equal(large.cost, null, "unpriced (CLI billing)");
	assert.equal(large.maxTokens, null, "no published output cap");
	assert.equal(large.contextWindow, 1_048_576, "the plan catalog's window rides (unlike claude-code)");
	assert.deepEqual(large.input, ["text", "image"]);
	assert.deepEqual(large.supportedLevels, ["low", "medium", "high"]);
	assert.equal(catalogContextLimits().get(`${VIBE_PROVIDER}:mistral-large-4-0`), 1_048_576);

	const free = rows.find((m) => m.id === "zai-glm-5-3-flash-vibe-free")!;
	assert.equal(free.name, "GLM 5.3 Flash (Mistral Hosted, Free)");
	assert.equal(free.contextWindow, 262_144);
	assert.deepEqual(rows.find((m) => m.id === "zai-glm-5-3")!.input, ["text"], "the pinned alias is text-only");
	assert.equal(providerKeyPresent(VIBE_PROVIDER), true);
});

test("rows hide when the opt-in is off, even with a meeting binary", async (t) => {
	await withVibe(t, false);
	assert.equal(vibeAvailable(), false);
	assert.equal(catalogProviders().find((p) => p.id === VIBE_PROVIDER)?.keyPresent, false);
	assert.equal(modelCatalog().models.some((m) => m.provider === VIBE_PROVIDER), false);
	assert.equal(providerKeyPresent(VIBE_PROVIDER), false);
});

test("rows hide when the binary is too old", async (t) => {
	await withVibe(t, true, "vibe 3.2.2");
	assert.equal(vibeAvailable(), false);
	assert.equal(catalogProviders().find((p) => p.id === VIBE_PROVIDER)?.keyPresent, false);
	assert.equal(modelCatalog().models.some((m) => m.provider === VIBE_PROVIDER), false);
});

test("Windows hides the rows even when enabled and meeting", async (t) => {
	await withVibe(t, true);
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32" });
	t.after(() => {
		if (platform) Object.defineProperty(process, "platform", platform);
	});
	assert.equal(vibeAvailable(), false);
	assert.equal(catalogProviders().find((p) => p.id === VIBE_PROVIDER)?.keyPresent, false);
	assert.equal(modelCatalog().models.some((m) => m.provider === VIBE_PROVIDER), false);
	assert.equal(catalogContextLimits().has(`${VIBE_PROVIDER}:mistral-large-4-0`), false);
});

test("the provider registers in piModels() beside claude-code's", () => {
	const ids = piModels().getModels(VIBE_PROVIDER).map((m) => m.id);
	assert.equal(ids.length, 6);
	assert.ok(ids.includes("mistral-large-4-0"));
	const engine = piEngineForSpec({ provider: VIBE_PROVIDER, id: "mistral-large-4-0" });
	assert.equal(engine.model.provider, VIBE_PROVIDER);
	assert.equal(engine.model.id, "mistral-large-4-0");
});

// ─── CLI billing labels and pricing (task 7.3) ────────────────────────────────

import React from "react";
import type { TurnUsage } from "../src/core/index.ts";
const { callCost, sessionCost, jobCost } = await import("../src/server/pricing.ts");
const { isSubscriptionModel, sumSteps } = await import("../src/core/index.ts");
const { accumulateJobUsage } = await import("../src/core/contracts/jobs.ts");
const { toModelDto } = await import("../src/server/model-catalog.ts");
const { isCliBilledModel } = await import("../components/stats-bar.tsx");
const { renderWithInteractionLayers } = await import("./interaction-layer-render.tsx");
const { ModelMenuList } = await import("../components/settings/model-menu.tsx");
const { StatsBar } = await import("../components/stats-bar.tsx");
const { VIBE_MODELS } = await import("../src/agent/vibe/provider.ts");

const pricingStep = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: undefined };

test("vibe turns are token-metered but never dollar-priced, in every pricing surface", async (t) => {
	await withVibe(t, true);
	for (const model of VIBE_MODELS) {
		const id = `${model.provider}:${model.id}`;
		const turn: TurnUsage = { id: "vibe-turn", messageId: "vibe-message", at: "2026-12-14T00:00:00Z", model: id, steps: [pricingStep] };
		assert(!isSubscriptionModel(id), `${id} must not classify as a subscription connection`);
		assert.equal(callCost(pricingStep, id), null, `${id}: no dollar estimate from the zero-rate placeholder`);
		const pricing = sessionCost({ turns: [turn] });
		assert.equal(pricing.unpriced, 1);
		assert.equal(pricing.subscription, undefined);
		assert.equal(pricing.turnCosts[turn.id], null);
		assert.deepEqual(sumSteps(turn.steps), { ...pricingStep, cacheWrite1hTokens: undefined, reasoningTokens: undefined }, `${id}: tokens stay metered`);
		assert.equal(jobCost({ usage: accumulateJobUsage(undefined, id, pricingStep) }), null);
	}
});

test("sessions show the shared CLI label for vibe turns, with no $0 anywhere", async (t) => {
	const vibe: TurnUsage = { id: "vibe", messageId: "vibe", at: "2026-12-14T00:00:00Z", model: `${VIBE_PROVIDER}:mistral-large-4-0`, steps: [pricingStep] };
	const html = renderWithInteractionLayers(React.createElement(StatsBar, { turns: [vibe], pricing: sessionCost({ turns: [vibe] }) }));
	assert(!html.includes("$0"));
	assert.match(html, /data-testid="stats-cost">CLI<\/span>/);
	assert.equal(isCliBilledModel(vibe.model), true);
	assert.equal(isCliBilledModel("openrouter:fixture"), false);

	// Mixed sessions fold every external CLI into ONE label; API dollars stay exact.
	const api = { ...vibe, id: "api", messageId: "api", model: "openai:fixture" };
	const pricing = { cost: 0.12, unpriced: 1, turnCosts: { vibe: null as number | null, api: 0.12 } };
	const mixed = renderWithInteractionLayers(React.createElement(StatsBar, { turns: [api, vibe], pricing }));
	assert.match(mixed, /data-testid="stats-cost">\$0\.1200 \+ CLI<\/span>/);
	const both = renderWithInteractionLayers(React.createElement(StatsBar, {
		turns: [api, vibe, { ...vibe, id: "cc", messageId: "cc", model: "claude-code:sonnet" }],
		pricing: { ...pricing, unpriced: 2, turnCosts: { vibe: null as number | null, api: 0.12, cc: null as number | null } },
	}));
	assert.match(both, /data-testid="stats-cost">\$0\.1200 \+ CLI<\/span>/, "both external CLIs share one CLI label");
});

test("model menus label vibe rows CLI-billed, titled with the Vibe configuration", () => {
	const html = renderWithInteractionLayers(React.createElement(ModelMenuList, {
		models: VIBE_MODELS.map(toModelDto), effectiveId: undefined, onPick: () => {},
	}));
	assert.equal((html.match(/>CLI billing<\/span>/g) ?? []).length, VIBE_MODELS.length);
	assert.match(html, /your Vibe configuration; LearnHarness does not estimate it/);
	assert(!html.includes("$0")); assert(!html.includes("USD per 1M")); assert(!html.includes("(subscription)"));
});
