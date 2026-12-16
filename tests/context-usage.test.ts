import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_PROVIDER, VIBE_PROVIDER, estimateContextTokens, lastAssistantUsageIndex, measuredContextTokens, newCompactionMarker, toLlmMessages, type LhMessage } from "../src/core/index.ts";
import { SessionModel } from "../components/session-core.ts";

function assistant(id: string, stopReason: AssistantMessage["stopReason"] = "stop", total = 999_999): LhMessage {
	return { id, role: "assistant", content: [{ type: "text", text: "fixture" }], api: "openai-completions", provider: "openrouter", model: "fixture", stopReason, timestamp: 1,
		usage: { input: 10_000, output: 1_000, cacheRead: 70_000, cacheWrite: 2_000, reasoning: 500, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as LhMessage;
}
const marker = () => newCompactionMarker("educational summary", { firstKeptMessageId: "old", tokensBefore: 110_001, at: "fixture" });

test("meter sums four disjoint fields, ignoring reasoning subset and totalTokens overrides", () => {
	assert.equal(measuredContextTokens([assistant("old")]), 83_000);
	assert.equal(measuredContextTokens([]), null);
	for (const stop of ["stop", "length", "toolUse"] as const) assert.equal(measuredContextTokens([assistant("a", stop)]), 83_000);
});

test("newest marker invalidates retained pre-cut usage; summarizer money log cannot supply a measurement", () => {
	const old = assistant("old");
	assert.equal(measuredContextTokens([old, marker()]), null);
	assert.equal(measuredContextTokens([old, marker(), assistant("fresh")]), 83_000);
	assert.equal(measuredContextTokens([old, marker(), assistant("fresh"), marker()]), null);
	// The summarizer is logged as a money-channel turn, never an assistant
	// in the native conversation list. No money-channel input exists here.
});

test("errors, aborts, all-zero/invalid usage and unfinished slots preserve the previous valid reading", () => {
	const old = assistant("old");
	for (const stop of ["error", "aborted"] as const) assert.equal(measuredContextTokens([old, assistant("bad", stop)]), 83_000);
	const zero = assistant("zero") as AssistantMessage & { id: string };
	zero.usage = { ...zero.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	assert.equal(measuredContextTokens([old, zero]), 83_000);
	assert.equal(measuredContextTokens([zero]), null);
	assert.equal(measuredContextTokens([old, assistant("partial")], new Set(["partial"])), 83_000);
	assert.equal(measuredContextTokens([marker(), assistant("bad", "error")]), null);
});

test("Antigravity occupancy is measured separately from cumulative usage, and not sent to the model", () => {
	const agy = { ...assistant("agy"), provider: ANTIGRAVITY_PROVIDER, cliContextUsed: 35_000 } as LhMessage;
	const reloaded = JSON.parse(JSON.stringify(agy)) as LhMessage;
	const occupancy = (messages: LhMessage[], incompleteIds?: ReadonlySet<string>) => measuredContextTokens(messages, incompleteIds, true);
	assert.equal(occupancy([reloaded]), 35_000);
	assert.equal(occupancy([reloaded], new Set(["agy"])), null);
	assert.equal(occupancy([{ ...agy, stopReason: "aborted" } as LhMessage]), null);
	for (const used of [undefined, 0, -1, 1.5, Infinity]) {
		assert.equal(occupancy([{ ...agy, cliContextUsed: used }]), null, "cumulative usage cannot serve as occupancy fallback");
	}
	assert.equal(occupancy([agy, marker()]), null);
	assert.ok(!("cliContextUsed" in toLlmMessages([agy])[0]!));
	assert.equal(agy.cliContextUsed, 35_000);
	assert.equal(measuredContextTokens([{ ...assistant("other"), cliContextUsed: 123 }]), 83_000);
	const model = new SessionModel({ chatId: "fixture", initialMessages: [] });
	model.applyWireEvent({ type: "message_start", message: agy });
	model.applyWireEvent({ type: "message_update", message: agy });
	assert.equal(model.getState("antigravity:fixture").contextTokens, null);
	model.applyWireEvent({ type: "message_end", message: agy });
	assert.equal(model.getState("antigravity:fixture").contextTokens, 35_000);
});

test("the ordinary meter uses 0.8.0 usage buckets after a saved Antigravity reply", () => {	const agy = { ...assistant("former-native"), provider: ANTIGRAVITY_PROVIDER, cliContextWindow: 66_000, cliContextUsed: 2_000 } as LhMessage;
	const model = new SessionModel({ chatId: "fixture", initialMessages: [agy] });
	assert.equal(model.getState().contextTokens, 83_000, "an unresolved picker must not select native occupancy");
	assert.equal(model.getState("antigravity:fixture").contextTokens, 2_000);
	assert.equal(model.getState("openrouter:fixture").contextTokens, 83_000, "the denominator can change before the first new reply");
	assert.equal(model.getState("claude-code:opus").contextTokens, 83_000);
	assert.equal(measuredContextTokens([{ ...agy, cliContextUsed: undefined }]), 83_000, "missing native metadata does not hide legacy usage");
	model.applyWireEvent({ type: "message_end", message: assistant("fresh") });
	assert.equal(model.getState().contextTokens, 83_000);
});

test("live terminal-looking message_update is not completion; each message_end updates immediately", () => {
	const model = new SessionModel({ chatId: "fixture", initialMessages: [assistant("old")] });
	const fresh = assistant("live") as AssistantMessage & { id: string };
	fresh.usage = { ...fresh.usage, input: 20_000 };
	model.applyWireEvent({ type: "message_start", message: fresh });
	model.applyWireEvent({ type: "message_update", message: fresh });
	assert.equal(model.getState().contextTokens, 83_000);
	model.applyWireEvent({ type: "message_end", message: fresh });
	assert.equal(model.getState().contextTokens, 93_000);
	model.applyWireEvent({ type: "message_start", message: assistant("next") });
	assert.equal(model.getState().contextTokens, 93_000);
	model.applyWireEvent({ type: "message_end", message: assistant("next", "toolUse") });
	assert.equal(model.getState().contextTokens, 83_000);
	model.setMessages([assistant("old"), marker()]);
	assert.equal(model.getState().contextTokens, null);
});

test("the vibe gauge is the CLI's own reading; the export buckets serve only as its fallback", () => {
	const vibe = { ...assistant("vb"), provider: VIBE_PROVIDER, cliContextUsed: 9_349 } as LhMessage;
	const gauge = (messages: LhMessage[], incompleteIds?: ReadonlySet<string>) => measuredContextTokens(messages, incompleteIds, true);
	assert.equal(gauge([vibe]), 9_349);
	assert.equal(gauge([vibe], new Set(["vb"])), null, "a live vibe slot is not yet an anchor");
	assert.equal(gauge([{ ...vibe, stopReason: "aborted" } as LhMessage]), null);
	// An absent or invalid gauge falls back to the usage buckets (the
	// export-based reading), unlike antigravity whose buckets cannot serve.
	for (const used of [undefined, 0, -1, 1.5, Infinity]) {
		assert.equal(gauge([{ ...vibe, cliContextUsed: used }]), 83_000, `invalid gauge ${String(used)} falls back to buckets`);
	}
	assert.equal(gauge([vibe, marker()]), null, "a newer compaction marker invalidates the CLI-side reading too");
	// Without CLI occupancy selected the buckets win, as for any provider.
	assert.equal(measuredContextTokens([vibe]), 83_000);
	assert.ok(!("cliContextUsed" in toLlmMessages([vibe])[0]!), "the extension never reaches the model");
	// The compaction trigger reads the gauge only for a vibe request; other
	// requests re-anchor on the buckets.
	const vibeRequest = { provider: VIBE_PROVIDER } as unknown as Model<"openai-completions">;
	assert.equal(lastAssistantUsageIndex([vibe], VIBE_PROVIDER), 0);
	assert.equal(estimateContextTokens([vibe], vibeRequest).usageTokens, 9_349);
	assert.equal(estimateContextTokens([vibe], { provider: "openrouter" } as unknown as Model<"openai-completions">).usageTokens, 999_999, "another request re-anchors on the recorded usage");
});

test("the vibe gauge drives the meter only when a vibe model is selected", () => {
	const vibe = { ...assistant("vb"), provider: VIBE_PROVIDER, cliContextUsed: 9_349 } as LhMessage;
	const model = new SessionModel({ chatId: "fixture", initialMessages: [vibe] });
	assert.equal(model.getState().contextTokens, 83_000, "an unresolved picker must not select the CLI gauge");
	assert.equal(model.getState(`vibe:fixture`).contextTokens, 9_349);
	assert.equal(model.getState("openrouter:fixture").contextTokens, 83_000, "the denominator can change before the first new reply");
	assert.equal(model.getState("claude-code:opus").contextTokens, 83_000);
});
