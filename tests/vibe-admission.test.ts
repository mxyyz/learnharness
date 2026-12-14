/**
 * Admission point-cuts (task 6.4): the vibe branches beside claude-code's at
 * every place a request enters — background compaction admission in
 * chat-handler, plugin one-shot identity in plugin-inference, side questions
 * in side-chat, and the side-context budget's window source. The in-flight
 * invariant is structural (availability is consulted at admission only) and
 * is pinned here by completing a parked run after the opt-in flips off.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createFauxCore, fauxAssistantMessage, fauxText, normalizeContext, type Api, type AssistantMessage, type Message, type Model, type SimpleStreamOptions, type StreamFunction, type Tool } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { PiEngine } from "../src/agent/models.ts";
import type { LhMessage } from "../src/core/index.ts";
import type { VibeStreamOptions } from "../src/agent/vibe/stream.ts";

assert.equal(process.env.NODE_ENV, "test");
const scratch = mkdtempSync(join(tmpdir(), "lh-vibe-admission-"));
process.env.LH_DATA_DIR = join(scratch, "data");
process.env.LH_AUTH_FILE = join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "offline-test-presence-only";
writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => rmSync(scratch, { recursive: true, force: true }));

const { connectionBackgroundAllowed } = await import("../src/server/chat-handler.ts");
const { streamSideAnswer } = await import("../src/agent/side-chat.ts");
const { createPluginInference } = await import("../src/server/plugin-inference.ts");
const { refreshVibeInstallation, vibeAvailable } = await import("../src/server/vibe-config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { SETTINGS_FILE } = await import("../config.ts");
const { sideContextWindow } = await import("../src/server/side-context-budget.ts");
const { cliContextWindowOf } = await import("../src/core/native-messages.ts");
const { VIBE_PROVIDER } = await import("../src/core/contracts/vibe.ts");
const { VIBE_MODELS } = await import("../src/agent/vibe/provider.ts");
const { createVibeStreamFunction } = await import("../src/agent/vibe/stream.ts");

const MODEL = VIBE_MODELS[0]!;
const ECHO_TOOL: Tool = { name: "echo", description: "Echoes text", parameters: { type: "object", properties: {} } };
const CALL_ECHO = (input: Record<string, unknown>) => JSON.stringify({ fake: "call-tool", name: "lh.echo", input });
const EFFECT_ECHO = (input: Record<string, unknown>) => JSON.stringify({
	type: "effect",
	detail: { toolName: "lh.echo", input, kind: "toolCall", display: "lh.echo" },
});
const REPLY = () => JSON.stringify({ fake: "reply" });
const FAKE_VIBE = fileURLToPath(new URL("./fixtures/vibe/fake-vibe.mjs", import.meta.url));

/** The opt-in suite's idiom: restore the settings record after. */
function restoreSettings(t: TestContext) {
	const previous = readSettings();
	t.after(() => {
		if (previous) writeSettings(previous);
		else rmSync(SETTINGS_FILE, { force: true });
	});
}

// ─── Background admission (chat-handler's fresh availability gate) ────────────

test("background admission refuses an unavailable vibe, fresh per call", async (t) => {
	restoreSettings(t);
	// Unprobed: fail closed even with the opt-in on — the same law the
	// catalog picker applies (an enabled CLI is not an available one).
	writeSettings({ version: 1, vibe: { enabled: true } });
	assert.equal(connectionBackgroundAllowed(VIBE_PROVIDER), false);

	await refreshVibeInstallation(() => "/fake/vibe", async () => "vibe 3.2.3");
	assert.equal(connectionBackgroundAllowed(VIBE_PROVIDER), true, "enabled + a meeting binary: background runs may start");
	assert.equal(vibeAvailable(), true);

	// Fresh per call: flipping the opt-in off refuses the NEXT background
	// admission without re-probing — and never touches an admitted run.
	writeSettings({ version: 1 });
	assert.equal(connectionBackgroundAllowed(VIBE_PROVIDER), false);
});

test("the claude-code leg of the gate is unchanged; ordinary providers keep no CLI gate", (t) => {
	restoreSettings(t);
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-admission-claude-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = { PATH: process.env.PATH, HOME: process.env.HOME, npm_config_prefix: process.env.npm_config_prefix };
	t.after(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	writeSettings({ version: 1, claudeCode: { enabled: true } });
	process.env.PATH = dir;
	process.env.HOME = dir;
	delete process.env.npm_config_prefix;

	assert.equal(connectionBackgroundAllowed("claude-code"), false, "opt-in on, CLI absent");
	writeFileSync(join(dir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
	assert.equal(connectionBackgroundAllowed("claude-code"), true, "binary presence satisfies the gate");

	// Ordinary API providers: no CLI/consent gate applies at all — the
	// subscription branch only consults them (checked elsewhere).
	assert.equal(connectionBackgroundAllowed("openrouter"), true);
});

// ─── An admitted run completes when the opt-in flips off mid-run ──────────────

type RunCall = { args: string[]; exited: Promise<number | null>; child: ChildProcessWithoutNullStreams };

function createFakeRun(t: TestContext, scenarios: string[][]) {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-admission-run-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dirs = { journals: join(dir, "journals"), runs: join(dir, "runs") };
	const calls: RunCall[] = [];
	const runVibe = (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
		const script = scenarios[Math.min(calls.length, scenarios.length - 1)]!;
		const scenarioFile = join(dir, `scenario-${calls.length}.jsonl`);
		writeFileSync(scenarioFile, `${script.join("\n")}\n`);
		const child = spawn(process.execPath, [FAKE_VIBE, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_VIBE_SCENARIO: scenarioFile },
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
		t.after(() => child.kill("SIGKILL"));
		const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
		calls.push({ args, exited, child });
		return child;
	};
	return { runVibe, calls, dirs };
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
	const all: T[] = [];
	for await (const event of source) all.push(event);
	return all;
}

test("a run admitted before the opt-in flips off completes when switched off mid-run", async (t) => {
	const fake = createFakeRun(t, [[CALL_ECHO({ text: "hi" }), EFFECT_ECHO({ text: "hi" }), REPLY()]]);
	restoreSettings(t);
	await refreshVibeInstallation(() => "/fake/vibe", async () => "vibe 3.2.3");

	const streamFn: StreamFunction<Api, VibeStreamOptions> = createVibeStreamFunction(fake.runVibe, fake.dirs);
	const chatId = "vibe-admission-mid-run-chat";
	const reported: string[] = [];
	const run = async (messages: Message[], options: VibeStreamOptions): Promise<AssistantMessage> => {
		const context = normalizeContext({ systemPrompt: "You are a tutor.", messages, tools: [ECHO_TOOL] });
		const events = await collect(streamFn(MODEL, context, { sessionId: chatId, ...options }));
		const terminal = events.at(-1) as { type: string; message?: AssistantMessage };
		assert.ok(terminal.type === "done" || terminal.type === "error", `turn ended with ${terminal.type}`);
		return terminal.message!;
	};

	// Turn 1: admitted while vibe is available — the held call parks the run.
	const first = await run([{ role: "user", content: "hold a question", timestamp: 0 }], {
		vibeSession: null,
		onVibeSession: (id: string) => reported.push(id),
	});
	assert.equal(first.stopReason, "toolUse");

	// The opt-in flips off while the run is parked. The admission gate
	// refuses NEW runs, but the in-flight one is untouched.
	writeSettings({ version: 1 });
	assert.equal(vibeAvailable(), false);

	// The learner answers: the same parked run continues in-process.
	const call = first.content.find((block) => block.type === "toolCall")! as { id: string };
	const second = await run(
		[
			{ role: "user", content: "hold a question", timestamp: 0 },
			first,
			{ role: "toolResult", toolCallId: call.id, toolName: "echo", content: [{ type: "text", text: "ECHO:hi" }], isError: false, timestamp: 0 },
		],
		{ vibeSession: { id: reported[0]!, model: MODEL.id, thinking: null } },
	);
	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "ECHO:hi" }]);
	assert.equal(fake.calls.length, 1, "the answer continued the parked run without re-consulting availability");
	assert.equal(await fake.calls[0]!.exited, 0, "the admitted run settled on its own");
});

// ─── Plugin one-shot identity (plugin-inference's point-cut) ──────────────────

function pluginListing(pin: { provider: string; id: string }) {
	return {
		models: [{
			provider: pin.provider, id: pin.id, name: "Fixture model", reasoning: true,
			input: ["text", "image"], supportedLevels: ["low", "medium", "high"],
			cost: null, contextWindow: 1_048_576, maxTokens: null,
		}],
		providers: [{ id: pin.provider, envVar: "", keyPresent: true }],
		defaults: null, rolePins: null, slots: { strong: null, cheap: null, vision: null },
	};
}

function pluginDone(spec: { provider: string; id: string }): AssistantMessage {
	return {
		role: "assistant", api: "vibe-cli" as never, provider: spec.provider, model: spec.id,
		content: [{ type: "text", text: "One-shot answer" }],
		usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: 1,
	};
}

test("one-shot plugin inference never gives vibe a reusable session id", async (t) => {
	const pin = { provider: VIBE_PROVIDER, id: MODEL.id, thinkingLevel: "medium" as const };
	const directory = mkdtempSync(join(tmpdir(), "lh-vibe-admission-plugin-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const controller = new AbortController();
	t.after(() => controller.abort());
	const calls: (SimpleStreamOptions | undefined)[] = [];
	const adapter = createPluginInference({ signal: controller.signal, dataDirectory: directory }, {
		catalog: async () => pluginListing(pin) as never,
		providerKeyPresent: () => true,
		engineForSpec: (spec) => ({
			model: { api: "vibe-cli", provider: spec.provider, id: spec.id } as never,
			level: "medium",
			streamFn: (_model: unknown, _context: unknown, options: SimpleStreamOptions | undefined) => {
				const stream = new AssistantMessageEventStream();
				const done = pluginDone(spec);
				stream.push({ type: "start", partial: done });
				stream.push({ type: "done", reason: "stop", message: done });
				stream.end();
				calls.push(options);
				return stream;
			},
		}),
	});

	const request = { model: pin, context: { messages: [{ role: "user" as const, content: "One-shot task", timestamp: 1 }] } };
	await adapter.inference.complete({ ...request, purpose: "user" as const });
	for await (const _event of adapter.inference.stream({ ...request, purpose: "background" as const })) { /* drain */ }

	// The options carry no sessionId at all: the stream function receives the
	// exact absence that makes the vibe run one-shot (no session flags, and
	// the run is killed after its turn instead of parking in the registry).
	assert.equal(calls.length, 2);
	for (const options of calls) assert.equal(options?.sessionId, undefined);
});

// ─── Side questions (side-chat's point-cut) ───────────────────────────────────

test("side questions never resume a Vibe live process; API providers ride the chat id", async () => {
	const buildFaux = () => {
		const faux = createFauxCore({});
		faux.setResponses([fauxAssistantMessage([fauxText("offline answer")])]);
		return faux;
	};

	const seenVibe: (string | undefined)[] = [];
	const vibeFaux = buildFaux();
	const vibeEngine: PiEngine = {
		model: { ...vibeFaux.getModel(), provider: VIBE_PROVIDER, id: MODEL.id } as Model<Api>,
		level: "off",
		streamFn: (model, context, options) => {
			seenVibe.push(options?.sessionId);
			return vibeFaux.streamSimple(model, context, options);
		},
	};
	const vibe = await streamSideAnswer({ engine: vibeEngine, instructions: "Offline", turns: [{ role: "user", text: "Why?" }], chatId: "chat_side_vibe" });
	assert.equal(vibe.outcome, "done");
	assert.deepEqual(seenVibe, [undefined], "a side question passes no session id to vibe");

	const seenApi: (string | undefined)[] = [];
	const apiFaux = buildFaux();
	const apiEngine: PiEngine = {
		model: { ...apiFaux.getModel(), provider: "openrouter" } as Model<Api>,
		level: "off",
		streamFn: (model, context, options) => {
			seenApi.push(options?.sessionId);
			return apiFaux.streamSimple(model, context, options);
		},
	};
	const api = await streamSideAnswer({ engine: apiEngine, instructions: "Offline", turns: [{ role: "user", text: "Why?" }], chatId: "chat_side_api" });
	assert.equal(api.outcome, "done");
	assert.deepEqual(seenApi, ["chat_side_api"], "the OpenCode Go session-header law still applies");
});

// ─── The side-context budget's window source (D8 divergence pinned) ──────────

test("the side budget keeps vibe's plan-catalog window; the session-report channel stays claude-code-only", () => {
	const vibeAssistant = {
		id: "vibe-report-attempt",
		role: "assistant",
		content: [{ type: "text", text: "answer" }],
		api: "vibe-cli",
		provider: VIBE_PROVIDER,
		model: MODEL.id,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
		cliContextWindow: 999_999, // even a stamped one is not a vibe report
	} as never as LhMessage;
	assert.equal(cliContextWindowOf([vibeAssistant]), null, "vibe has no genuine session report");
	const selected = { provider: VIBE_PROVIDER, id: MODEL.id };
	assert.equal(sideContextWindow([vibeAssistant], selected, 1_048_576, false), 1_048_576);
	assert.equal(sideContextWindow([vibeAssistant], selected, 1_048_576, true), 1_048_576, "retry never filters vibe history");
});
