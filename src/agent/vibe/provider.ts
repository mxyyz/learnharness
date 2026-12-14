import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";

import { VIBE_API, VIBE_PROVIDER } from "./constants.ts";

/** LH's thinking vocabulary (off…max) mapped onto each model's exact words
 * from the CLI's plan catalog; null = the model has no such level (pi drops
 * it from supported levels; pins clamp nearest on writes). */
function levelMap(levels: readonly string[]): Model<Api>["thinkingLevelMap"] {
	return {
		off: levels.includes("none") ? "none" : null,
		minimal: null,
		low: levels.includes("low") ? "low" : null,
		medium: levels.includes("medium") ? "medium" : null,
		high: levels.includes("high") ? "high" : null,
		xhigh: levels.includes("xhigh") ? "xhigh" : null,
		max: levels.includes("max") ? "max" : null,
	};
}

const SHARED_MODEL_FIELDS = {
	api: VIBE_API,
	provider: VIBE_PROVIDER,
	baseUrl: "",
	// Pi-required placeholders, not prices: the CLI's own auth/routing
	// determines charges. Server pricing and the client catalog report unpriced.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	// Pi-required placeholder; the plan catalog publishes no output cap.
	maxTokens: 128_000,
} satisfies Omit<Model<Api>, "id" | "name" | "input" | "contextWindow" | "thinkingLevelMap">;

/** Aliases, labels, context windows, reasoning levels and vision flags are
 * the CLI plan catalog's own values, verified 2026-12-14 against vibe 3.2.3
 * (see the change's design D6). */
export const VIBE_MODELS: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "mistral-large-4-0", name: "Mistral Large 4", input: ["text", "image"], contextWindow: 1_048_576, thinkingLevelMap: levelMap(["low", "medium", "high"]) },
	{ ...SHARED_MODEL_FIELDS, id: "mistral-medium-latest", name: "Mistral Medium 3.5", input: ["text", "image"], contextWindow: 262_144, thinkingLevelMap: levelMap(["none", "high"]) },
	{ ...SHARED_MODEL_FIELDS, id: "zai-glm-5-3", name: "GLM 5.3 (Mistral Hosted)", input: ["text"], contextWindow: 1_048_576, thinkingLevelMap: levelMap(["low", "high", "max"]) },
	{ ...SHARED_MODEL_FIELDS, id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash (Mistral Hosted)", input: ["text", "image"], contextWindow: 1_048_576, thinkingLevelMap: levelMap(["low", "high", "max"]) },
	{ ...SHARED_MODEL_FIELDS, id: "zai-glm-5-3-flash-vibe-free", name: "GLM 5.3 Flash (Mistral Hosted, Free)", input: ["text", "image"], contextWindow: 262_144, thinkingLevelMap: levelMap(["low", "high", "max"]) },
	{ ...SHARED_MODEL_FIELDS, id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash (Mistral Hosted)", input: ["text", "image"], contextWindow: 1_048_576, thinkingLevelMap: levelMap(["none", "low", "high", "max"]) },
];

export function createVibeProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	return createProvider({
		id: VIBE_PROVIDER,
		name: "Vibe (Mistral)",
		auth: { apiKey: { name: "Vibe CLI", resolve: async () => ({ auth: {}, source: "vibe CLI" }) } },
		models: VIBE_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
}
