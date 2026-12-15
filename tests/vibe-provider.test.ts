/**
 * Vibe provider contracts (src/core/contracts/vibe.ts) and provider catalog
 * (src/agent/vibe/provider.ts).
 *
 * The contract tests import through the core barrel to verify the export
 * surface; the catalog tests register a fresh pi model collection with a stub
 * stream function, so only the catalog and auth surface are under test there.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { clampThinkingLevel, createAssistantMessageEventStream, createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

import { VIBE_PROVIDER } from "../src/agent/vibe/constants.ts";
import { createVibeProvider, VIBE_MODELS } from "../src/agent/vibe/provider.ts";
import { VIBE_MINIMUM_VERSION, VIBE_PROVIDER as VIBE_PROVIDER_FROM_BARREL, type VibeStatus } from "../src/core/index.ts";

test("vibe contract values are exported from the core barrel", () => {
	assert.equal(VIBE_PROVIDER_FROM_BARREL, "vibe");
	assert.equal(VIBE_MINIMUM_VERSION, "3.2.3");
	const status: VibeStatus = {
		state: "version-unchecked",
		version: null,
		minimumVersion: VIBE_MINIMUM_VERSION,
	};
	assert.equal(status.minimumVersion, "3.2.3");
});

function createCollection() {
	const collection = createModels();
	collection.setProvider(createVibeProvider(() => createAssistantMessageEventStream()));
	return collection;
}

test("lists exactly the six plan-catalog aliases with their labels", () => {
	const models = createCollection().getModels(VIBE_PROVIDER);
	assert.deepEqual(
		models.map((m) => m.id),
		["mistral-large-4-0", "mistral-medium-latest", "zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-5-3-flash-vibe-free", "deepseek-v4-1-flash-1017"],
	);
	assert.deepEqual(
		models.map((m) => m.name),
		["Mistral Large 4", "Mistral Medium 3.5", "GLM 5.3 (Mistral Hosted)", "GLM 5.3 Flash (Mistral Hosted)", "GLM 5.3 Flash (Mistral Hosted, Free)", "DeepSeek V4.1 Flash (Mistral Hosted)"],
	);
});

test("thinkingLevelMap carries each model's exact CLI words", () => {
	const byId = Object.fromEntries(VIBE_MODELS.map((m) => [m.id, m.thinkingLevelMap]));
	assert.deepEqual(byId["mistral-large-4-0"], { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null });
	assert.deepEqual(byId["mistral-medium-latest"], { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null });
	assert.deepEqual(byId["zai-glm-5-3"], { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
	assert.deepEqual(byId["zai-glm-5-3-flash-vibe-free"], { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
	assert.deepEqual(byId["deepseek-v4-1-flash-1017"], { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
});

test("supported levels translate to the LH vocabulary per model", () => {
	const expected: Record<string, ReturnType<typeof getSupportedThinkingLevels>> = {
		"mistral-large-4-0": ["low", "medium", "high"],
		"mistral-medium-latest": ["off", "high"],
		"zai-glm-5-3": ["low", "high", "max"],
		"zai-glm-5-3-flash": ["low", "high", "max"],
		"zai-glm-5-3-flash-vibe-free": ["low", "high", "max"],
		"deepseek-v4-1-flash-1017": ["off", "low", "high", "max"],
	};
	for (const model of createCollection().getModels(VIBE_PROVIDER)) {
		assert.deepEqual(getSupportedThinkingLevels(model), expected[model.id], model.id);
	}
	// Clamps stay inside the model's own words (pi's nearest-clamp).
	assert.equal(clampThinkingLevel(createCollection().getModel(VIBE_PROVIDER, "mistral-large-4-0")!, "off"), "low");
});

test("carries the plan context windows and catalog vision flags", () => {
	const windows = Object.fromEntries(VIBE_MODELS.map((m) => [m.id, [m.contextWindow, m.input]]));
	assert.deepEqual(windows["mistral-large-4-0"], [1_048_576, ["text", "image"]]);
	assert.deepEqual(windows["mistral-medium-latest"], [262_144, ["text", "image"]]);
	assert.deepEqual(windows["zai-glm-5-3"], [1_048_576, ["text"]]);
	assert.deepEqual(windows["zai-glm-5-3-flash"], [1_048_576, ["text", "image"]]);
	assert.deepEqual(windows["zai-glm-5-3-flash-vibe-free"], [262_144, ["text", "image"]]);
	assert.deepEqual(windows["deepseek-v4-1-flash-1017"], [1_048_576, ["text", "image"]]);
});

test("every cost field is zero", () => {
	for (const model of createCollection().getModels(VIBE_PROVIDER)) {
		assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	}
});

test("auth resolves as configured without any key", async () => {
	const collection = createCollection();
	assert.ok(await collection.checkAuth(VIBE_PROVIDER));
	assert.equal((await collection.getAvailable(VIBE_PROVIDER)).length, 6);
});
