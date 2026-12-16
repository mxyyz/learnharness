/**
 * Stream interpretation (task 6.2): the NDJSON journal → turn transcript
 * mapping (assistant message → reply, reasoning → thinking, user echoes and
 * completed effect entries ignored — admission is the tool-activity source),
 * export.json usage, and design D5's outcome → stop-reason table, driven
 * against fake-vibe's env-knob outcomes. Held-call round-trips and the
 * resumable stop (-32002) run through the real bridge.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Message,
	Model,
	StreamFunction,
	Tool,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

import { VIBE_MODELS } from "../src/agent/vibe/provider.ts";
import { createVibeStreamFunction, VIBE_CONTAINMENT_DIRS, type VibeContainmentDirs, type VibeStreamOptions, type VibeRemove, type RunVibe } from "../src/agent/vibe/stream.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const FAKE_VIBE = fileURLToPath(new URL("./fixtures/vibe/fake-vibe.mjs", import.meta.url));
const CHAT_ID = "vibe-stream-test-chat";
const ECHO_TOOL: Tool = { name: "echo", description: "Echoes text", parameters: { type: "object", properties: {} } };
const USER_ECHO = JSON.stringify({ fake: "user-echo" });
const REPLY = (text?: string) => JSON.stringify(text === undefined ? { fake: "reply" } : { fake: "reply", text });
const CALL_ECHO = (input: Record<string, unknown>) => JSON.stringify({ fake: "call-tool", name: "lh.echo", input });
/** A journal effect entry for the completed lh.echo call: the CLI's own
 * record of tool activity that admission already surfaced (design D4). */
const EFFECT_ECHO = (input: Record<string, unknown>) => JSON.stringify({
	type: "effect",
	detail: { toolName: "lh.echo", input, kind: "toolCall", display: "lh.echo" },
});

type RunCall = {
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	prompt: string | null;
	systemPrompt: string | null;
	socketExisted: boolean;
	exited: Promise<number | null>;
	child: ChildProcessWithoutNullStreams;
};

type FakeRun = { runVibe: RunVibe; calls: RunCall[]; dirs: VibeContainmentDirs };

/** Twin of vibe-harness's createFakeRun, with a scenario script per spawn so
 * multi-run tests (resume, rotation) can stage each run's behavior. */
function createFakeRun(t: TestContext, scenarios: string[][], extraEnv: Record<string, string> = {}): FakeRun {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-stream-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dirs: VibeContainmentDirs = { journals: join(dir, "journals"), runs: join(dir, "runs") };

	const calls: RunCall[] = [];
	const runVibe: RunVibe = (args, options) => {
		const script = scenarios[Math.min(calls.length, scenarios.length - 1)]!;
		const scenarioFile = join(dir, `scenario-${calls.length}.jsonl`);
		writeFileSync(scenarioFile, `${script.join("\n")}\n`);
		const child = spawn(process.execPath, [FAKE_VIBE, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_VIBE_SCENARIO: scenarioFile, ...extraEnv },
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
		t.after(() => child.kill("SIGKILL"));
		const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
		const socket = valueOf(args, "--agent-socket");
		const systemPromptFile = valueOf(args, "--system-prompt-file");
		calls.push({
			args,
			cwd: options.cwd,
			env: options.env,
			prompt: valueOf(args, "-p"),
			systemPrompt: systemPromptFile !== null && existsSync(systemPromptFile) ? readFileSync(systemPromptFile, "utf8") : null,
			socketExisted: socket !== null && existsSync(socket),
			exited,
			child,
		});
		return child;
	};
	return { runVibe, calls, dirs };
}

function valueOf(args: string[], flag: string): string | null {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] ?? null : null;
}

function getModel(): Model<Api> {
	const model = VIBE_MODELS[0];
	assert.ok(model);
	return model;
}

async function collectEvents(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

/** A multi-turn driver: one stream factory (one live-run owner) shared by
 * every turn, so in-process continuation can find the parked run. */
function createDriver(t: TestContext, scenarios: string[][], extraEnv: Record<string, string> = {}, remove?: VibeRemove) {
	const fake = createFakeRun(t, scenarios, extraEnv);
	const model = getModel();
	const streamFn: StreamFunction<Api, VibeStreamOptions> = createVibeStreamFunction(fake.runVibe, fake.dirs, remove);
	const reported: string[] = [];
	const push = (id: string) => reported.push(id);
	const run = async (messages: Message[], options?: VibeStreamOptions): Promise<AssistantMessage> => {
		const context = normalizeContext({ systemPrompt: "You are a tutor.", messages, tools: [ECHO_TOOL] });
		const events = await collectEvents(streamFn(model, context, { sessionId: CHAT_ID, ...options }));
		const terminal = events.at(-1);
		assert.ok(terminal && (terminal.type === "done" || terminal.type === "error"), `turn ended with ${terminal?.type}`);
		return terminal.type === "done" ? terminal.message : terminal.error;
	};
	return { ...fake, model, run, reported, push };
}

/** A single-turn driver for outcome/parse cases. */
async function runTurn(
	t: TestContext,
	scenario: string[],
	messages: Message[],
	extraEnv: Record<string, string> = {},
): Promise<{ message: AssistantMessage; call: RunCall }> {
	const driver = createDriver(t, [scenario], extraEnv);
	const message = await driver.run(messages);
	return { message, call: driver.calls[0]! };
}

const OUTCOME_ROWS = [
	{ name: "finished (exit 0) → stop with the streamed reply", outcome: null, stopReason: "stop", errorMessage: undefined as string | undefined },
	{ name: "refusal (exit 3) → error with the refusal message", outcome: "refusal", stopReason: "error", errorMessage: "The model declined to answer" },
	{ name: "length (exit 3) → length", outcome: "length", stopReason: "length", errorMessage: undefined },
	{ name: "deadline (exit 3) → aborted", outcome: "deadline", stopReason: "aborted", errorMessage: "Run exceeded its time limit" },
	{ name: "terminated (exit 3) → aborted with the abort fallback", outcome: "terminated", stopReason: "aborted", errorMessage: "Request was aborted" },
	{ name: "aborted (exit 4) → aborted", outcome: "aborted", stopReason: "aborted", errorMessage: "Run aborted" },
	{ name: "turn_limit (exit 3) → the bounded stop with the notice", outcome: "turn_limit", stopReason: "stop", errorMessage: "vibe run stopped early: turn_limit" },
	{ name: "token_limit (exit 3) → the bounded stop with the notice", outcome: "token_limit", stopReason: "stop", errorMessage: "vibe run stopped early: token_limit" },
	{ name: "price_limit (exit 3) → the bounded stop with the notice", outcome: "price_limit", stopReason: "stop", errorMessage: "vibe run stopped early: price_limit" },
	{ name: "usage_error (exit 1) → error with the CLI's message", outcome: "usage_error", stopReason: "error", errorMessage: "usage error" },
	{ name: "config_error (exit 1) → error with the CLI's message", outcome: "config_error", stopReason: "error", errorMessage: "config error" },
	{ name: "infrastructure_failure (exit 2) → error", outcome: "infrastructure_failure", stopReason: "error", errorMessage: "infrastructure failure" },
] as const;

test("design D5's outcome table maps each export outcome to its stop reason", async (t) => {
	for (const row of OUTCOME_ROWS) {
		await t.test(row.name, async () => {
			const extraEnv: Record<string, string> = row.outcome === null ? {} : { FAKE_VIBE_OUTCOME: row.outcome };
			const { message } = await runTurn(t, [USER_ECHO, REPLY("the streamed reply")], [{ role: "user", content: "hello", timestamp: 0 }], extraEnv);
			assert.equal(message.stopReason, row.stopReason);
			if (row.errorMessage !== undefined) assert.equal(message.errorMessage, row.errorMessage);
			else assert.equal(message.errorMessage, undefined);
		});
	}

	// The finished row's reply is the streamed assistant message, whole.
	await t.test("finished keeps the assistant message as the reply", async () => {
		const { message } = await runTurn(t, [USER_ECHO, REPLY("the streamed reply")], [{ role: "user", content: "hello", timestamp: 0 }]);
		assert.deepEqual(message.content, [{ type: "text", text: "the streamed reply" }]);
	});
});

test("usage is read from export.json after exit and metered with zero cost", async (t) => {
	const { message } = await runTurn(t, [USER_ECHO, REPLY("metered")], [{ role: "user", content: "hello", timestamp: 0 }], {
		FAKE_VIBE_USAGE: JSON.stringify({ input_tokens: 5, output_tokens: 6, cached_input_tokens: 7, total_tokens: 18 }),
	});
	// The CLI's total is input + output: the cached subset is already inside
	// the input count, so the export's own total (18) is not trusted.
	assert.deepEqual(message.usage, {
		input: 5, output: 6, cacheRead: 7, cacheWrite: 0, totalTokens: 11,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
});

test("the vibe system prompt carries the wait-tool rule after the base prompt", async (t) => {	const { call } = await runTurn(t, [USER_ECHO, REPLY("ok")], [{ role: "user", content: "hello", timestamp: 0 }]);
	const prompt = call.systemPrompt;
	assert.ok(prompt, "the run received a system-prompt file");
	assert.match(prompt, /You are a tutor\./, "the base prompt survives");
	const separator = prompt.lastIndexOf("\n\n---\n\n");
	assert.ok(separator !== -1, "the rule is appended with the plugin-instruction separator");
	assert.match(prompt.slice(separator), /\n\n---\n\nNEVER call the wait tool\./, "the wait rule follows the separator");
});

test("an aborted turn records the export's usage instead of zeros", async (t) => {
	const usage = { input_tokens: 900, output_tokens: 12, cached_input_tokens: 300, total_tokens: 1212 };
	const holdDir = mkdtempSync(join(tmpdir(), "lh-vibe-hold-"));
	const marker = join(holdDir, "held");
	t.after(() => rmSync(holdDir, { recursive: true, force: true }));
	const driver = createDriver(t, [
		[USER_ECHO, JSON.stringify({ fake: "hold" })],
	], { FAKE_VIBE_USAGE: JSON.stringify(usage), FAKE_VIBE_HOLD_MARKER: marker });
	const controller = new AbortController();

	// The turn cannot settle while the run streams, so drive it without
	// awaiting and stop once the child is up and holding.
	const pending = (async () => driver.run([{ role: "user", content: "still going", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push, signal: controller.signal }))();
	await until(() => existsSync(marker));
	controller.abort();
	const message = await pending;
	assert.equal(message.stopReason, "aborted");
	assert.equal(message.usage.input, 900, "the export's usage landed on the aborted turn");
	assert.equal(message.usage.totalTokens, 912);
});

test("reasoning entries become thinking and user echoes are ignored", async (t) => {
	const scenario = [
		USER_ECHO,
		JSON.stringify({ type: "reasoning", text: "weighing the options" }),
		REPLY("the answer"),
	];
	const { message } = await runTurn(t, scenario, [{ role: "user", content: "the learner input", timestamp: 0 }]);
	assert.deepEqual(message.content, [
		{ type: "thinking", thinking: "weighing the options" },
		{ type: "text", text: "the answer" },
	], "the user echo never enters the record; reasoning arrives before the reply");
});

test("a held call admits, round-trips in-process, and its effect entry does not duplicate the call", async (t) => {
	const driver = createDriver(t, [[
		CALL_ECHO({ text: "hi" }),
		EFFECT_ECHO({ text: "hi" }),
		REPLY(), // default text: the collected tool results
	]]);

	const first = await driver.run([{ role: "user", content: "teach me held calls", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push });
	assert.equal(first.stopReason, "toolUse");
	const call = first.content.find((block) => block.type === "toolCall");
	assert.ok(call, "the authenticated socket call became the turn's tool call");
	assert.equal(call.name, "echo");
	assert.deepEqual(call.arguments, { text: "hi" });

	// The learner answers several minutes later: the same CLI run continues.
	const second = await driver.run([
		{ role: "user", content: "teach me held calls", timestamp: 0 },
		first,
		{ role: "toolResult", toolCallId: call.id, toolName: "echo", content: [{ type: "text", text: "ECHO:hi" }], isError: false, timestamp: 0 },
	], { vibeSession: { id: driver.reported[0]!, model: driver.model.id, thinking: null }, onVibeSession: driver.push });

	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "ECHO:hi" }], "the reply text is the result the CLI received");
	assert.equal(driver.calls.length, 1, "the answer continued the parked run without a new spawn");
});

test("aborting a held call answers -32002, settles aborted, and leaves the session resumable", async (t) => {
	const driver = createDriver(t, [
		[CALL_ECHO({ text: "held" })],
		[USER_ECHO, REPLY("resumed after the stop")],
	]);
	const controller = new AbortController();

	const first = await driver.run([{ role: "user", content: "hold a question", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push, signal: controller.signal });
	assert.equal(first.stopReason, "toolUse");

	controller.abort();
	assert.equal(await driver.calls[0]!.exited, 4, "the CLI settled aborted on the -32002 answer, not on the SIGTERM backstop");

	// The learner's answer arrives after the stop: the session resumes in a
	// fresh run whose prompt carries the undelivered result.
	const call = first.content.find((block) => block.type === "toolCall")!;
	const second = await driver.run([
		{ role: "user", content: "hold a question", timestamp: 0 },
		first,
		{ role: "toolResult", toolCallId: call.id, toolName: "echo", content: [{ type: "text", text: "late answer" }], isError: false, timestamp: 0 },
	], { vibeSession: { id: driver.reported[0]!, model: driver.model.id, thinking: null }, onVibeSession: driver.push });

	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "resumed after the stop" }]);
	assert.equal(driver.calls.length, 2, "the answer resumed the session with a fresh run");
	const resumeArgs = driver.calls[1]!.args;
	assert.equal(valueOf(resumeArgs, "--resume"), driver.reported[0]);
	assert.match(resumeArgs.join(" "), /tool result echo[\s\S]*late answer/, "the undelivered result is composed into the resume prompt");
});

test("a user stop with no pending call terminates the process and the session stays resumable", async (t) => {
	// The held marker is written only after the child registered its SIGTERM
	// handler — aborting before that races the fixture's own termination.
	const holdDir = mkdtempSync(join(tmpdir(), "lh-vibe-hold-"));
	const marker = join(holdDir, "held");
	t.after(() => rmSync(holdDir, { recursive: true, force: true }));
	const driver = createDriver(t, [
		[USER_ECHO, JSON.stringify({ fake: "hold" })], // alive, nothing held on the socket
		[USER_ECHO, REPLY("resumed after the termination")],
	], { FAKE_VIBE_HOLD_MARKER: marker });
	const controller = new AbortController();

	// The turn cannot settle while the run streams, so drive it without
	// awaiting and stop once the child is up and holding.
	const pending = (async () => driver.run([{ role: "user", content: "still going", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push, signal: controller.signal }))();
	await until(() => existsSync(marker));
	controller.abort();
	const first = await pending;
	assert.equal(first.stopReason, "aborted");
	assert.equal(await driver.calls[0]!.exited, 3, "the process settled terminated on the SIGTERM, not the SIGKILL backstop");

	// The session stays resumable: the next (non-tool) input resumes it —
	// no undelivered tool result to compose, plain new input only.
	const second = await driver.run([
		{ role: "user", content: "still going", timestamp: 0 },
		first,
		{ role: "user", content: "again after the stop", timestamp: 0 },
	], { vibeSession: { id: driver.reported[0]!, model: driver.model.id, thinking: null }, onVibeSession: driver.push });
	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "resumed after the termination" }]);
	assert.equal(valueOf(driver.calls[1]!.args, "--resume"), driver.reported[0]);
});

test("a bridge that cannot start fails the turn before any model call", async (t) => {
	const driver = createDriver(t, [[USER_ECHO, REPLY("never spawned")]]);
	const savedTmp = process.env.TMPDIR;
	t.after(() => {
		if (savedTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmp;
	});
	// The socket directory is created under tmpdir(): a broken TMPDIR makes
	// the bridge's mkdtemp throw before the spawn happens.
	process.env.TMPDIR = join(savedTmp ?? tmpdir(), "does-not-exist-lh-vibe");

	const message = await driver.run([{ role: "user", content: "hello", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push });
	assert.equal(message.stopReason, "error");
	assert.equal(message.errorMessage, "vibe CLI failed to start");
	assert.equal(driver.calls.length, 0, "the run failed before any model call");
	assert.equal(driver.reported.length, 0, "no session was ever started");
});

async function until(condition: () => boolean, timeoutMs = 5_000) {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for the run");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** A remover whose every call fails like a held filesystem would (the D1
 * verification seam): errno-coded, so diagnostics carry the clean shape. */
function failingRemove(): VibeRemove {
	return async () => {
		throw Object.assign(new Error("fixture removal failure"), { code: "EPERM" });
	};
}

test("a cleanup failure never undoes a settled turn (D1)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	const driver = createDriver(t, [[USER_ECHO, REPLY("settled anyway")]], {}, failingRemove());
	const message = await driver.run([{ role: "user", content: "hello", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push });
	// The turn settles with the correct outcome and usage before cleanup.
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [{ type: "text", text: "settled anyway" }]);
	assert.equal(message.usage.totalTokens, 46);
	assert.equal(driver.reported.length, 1, "the session was reported before cleanup ran");
	// The removals are diagnosed with their errno code; the bridge close is
	// not a failure, so exactly the three directory removals are diagnosed.
	const diagnostics = logs.filter((line) => line.includes("cleanup failed"));
	assert.equal(diagnostics.length, 3, `expected three cleanup diagnostics, got ${JSON.stringify(logs)}`);
	for (const where of ["cwd", "private", "output"]) {
		assert.ok(diagnostics.some((line) => line.includes(`vibe CLI ${where} directory cleanup failed (EPERM); continuing`)), `missing the ${where} diagnostic`);
	}
	assert.ok(logs.every((line) => !line.includes("turn failed")), "the settled turn is not re-failed by cleanup");
});

test("a launch failure keeps its own error when cleanup also fails (D1)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	const runVibe: RunVibe = async () => {
		throw new Error("fixture launch failure");
	};
	const streamFn: StreamFunction<Api, VibeStreamOptions> = createVibeStreamFunction(runVibe, VIBE_CONTAINMENT_DIRS, failingRemove());
	const context = normalizeContext({ systemPrompt: "You are a tutor.", messages: [{ role: "user", content: "hello", timestamp: 0 }], tools: [ECHO_TOOL] });
	const events = await collectEvents(streamFn(getModel(), context, { sessionId: CHAT_ID, vibeSession: null }));
	const terminal = events.at(-1);
	assert.ok(terminal?.type === "error");
	assert.equal(terminal.error.stopReason, "error");
	assert.equal(terminal.error.errorMessage, "vibe CLI failed to start", "the launch error survives the cleanup failure");
	assert.ok(logs.some((line) => line.includes("vibe CLI turn failed: Error: fixture launch failure")), "the launch error is diagnosed as the primary error");
	assert.ok(logs.some((line) => line.includes("cleanup failed")), "the cleanup failure is diagnosed separately");
	assert.ok(!logs.some((line) => line.includes("cleanup failed") && line.includes("fixture launch failure")), "cleanup does not replace the launch error");
});

test("a fresh journal gauge anchors the final assistant message (D2)", async (t) => {
	const driver = createDriver(t, [[USER_ECHO, REPLY("the reply")]], {
		FAKE_VIBE_META: JSON.stringify({ active_model: "mistral-large-4-0", input_tokens: 900, output_tokens: 49 }),
	});
	const message = await driver.run([{ role: "user", content: "hello", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push });
	assert.equal((message as LhMessage).cliContextUsed, 949, "the gauge is the CLI's own reading");
	assert.equal(message.usage.totalTokens, 46, "the export usage still lands as the recorded usage");
});

test("a multi-call run anchors on the journal's gauge, not the export sum (D2)", async (t) => {
	const driver = createDriver(t, [
		[USER_ECHO, CALL_ECHO({ text: "hi" })],
		[EFFECT_ECHO({ text: "hi" }), REPLY("the second call's reply")],
	], {
		FAKE_VIBE_USAGE: JSON.stringify({ input_tokens: 5_000, output_tokens: 100, cached_input_tokens: 0, total_tokens: 5_100 }),
		FAKE_VIBE_META: JSON.stringify({ active_model: "mistral-large-4-0", input_tokens: 9_000, output_tokens: 349 }),
	});
	const first = await driver.run([{ role: "user", content: "teach me held calls", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push });
	assert.equal(first.stopReason, "toolUse");
	const call = first.content.find((block) => block.type === "toolCall");
	assert.ok(call);
	const second = await driver.run([
		{ role: "user", content: "teach me held calls", timestamp: 0 },
		first,
		{ role: "toolResult", toolCallId: call.id, toolName: "echo", content: [{ type: "text", text: "ECHO:hi" }], isError: false, timestamp: 0 },
	], { vibeSession: { id: driver.reported[0]!, model: driver.model.id, thinking: null }, onVibeSession: driver.push });
	assert.equal(second.stopReason, "stop");
	// The gauge is the CLI's own reading of the last reply (9349), not the
	// two-call export sum (5100): the anchor never multi-counts a run.
	assert.equal((second as LhMessage).cliContextUsed, 9_349);
	assert.equal(second.usage.totalTokens, 5_100, "the export usage lands un-double-counted as the recorded usage");
});

test("an absent, stale, zero, or unreadable gauge falls back to the export anchor (D2)", async (t) => {
	const messages: Message[] = [{ role: "user", content: "hello", timestamp: 0 }];
	const usage = { input: 12, output: 34, cacheRead: 0, cacheWrite: 0, totalTokens: 46, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

	// Journal missing: the older-CLI / killed-process fallback.
	const missing = await runTurn(t, [USER_ECHO, REPLY("fallback")], messages);
	assert.equal((missing.message as LhMessage).cliContextUsed, undefined);
	assert.deepEqual(missing.message.usage, usage);

	// Stale: context_unmeasured keeps the reading but flags it.
	const stale = await runTurn(t, [USER_ECHO, REPLY("fallback")], messages, {
		FAKE_VIBE_META: JSON.stringify({ active_model: "mistral-large-4-0", input_tokens: 900, output_tokens: 49 }),
		FAKE_VIBE_CONTEXT_UNMEASURED: "1",
	});
	assert.equal((stale.message as LhMessage).cliContextUsed, undefined);
	assert.deepEqual(stale.message.usage, usage);

	// Zero gauge: nothing to anchor on.
	const zero = await runTurn(t, [USER_ECHO, REPLY("fallback")], messages, {
		FAKE_VIBE_META: JSON.stringify({ active_model: "mistral-large-4-0", input_tokens: 0, output_tokens: 0 }),
	});
	assert.equal((zero.message as LhMessage).cliContextUsed, undefined);
	assert.deepEqual(zero.message.usage, usage);

	// An unreadable journal is a fallback condition, never a turn failure.
	const corrupt = await runTurn(t, [USER_ECHO, REPLY("fallback")], messages, { FAKE_VIBE_META: "not-json" });
	assert.equal((corrupt.message as LhMessage).cliContextUsed, undefined);
	assert.equal(corrupt.message.stopReason, "stop");
	assert.deepEqual(corrupt.message.usage, usage);
});

test("a resolved-config violation is diagnosed without failing the turn (D3)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	const { message } = await runTurn(t, [USER_ECHO, REPLY("the reply")], [{ role: "user", content: "hello", timestamp: 0 }], {
		FAKE_VIBE_EXPORT_CONFIG: JSON.stringify({ bypass_tool_permissions: true, enable_auto_approve: true }),
	});
	assert.equal(message.stopReason, "stop", "the violation never fails the turn");
	const diagnostics = logs.filter((line) => line.includes("resolved config carries"));
	assert.equal(diagnostics.length, 1);
	assert.match(diagnostics[0]!, /bypass_tool_permissions and enable_auto_approve despite the auto-approve clamp/);
});

test("a clamped resolved config stays silent (D3)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	const { message } = await runTurn(t, [USER_ECHO, REPLY("the reply")], [{ role: "user", content: "hello", timestamp: 0 }], {
		FAKE_VIBE_EXPORT_CONFIG: JSON.stringify({ bypass_tool_permissions: false, enable_auto_approve: false }),
	});
	assert.equal(message.stopReason, "stop");
	assert.equal(logs.filter((line) => line.includes("resolved config carries")).length, 0, "a clean posture is silent");
});

test("an export without config (pre-session usage errors) skips the posture check (D3)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	const message = await runTurn(t, [USER_ECHO, REPLY("never settles")], [{ role: "user", content: "hello", timestamp: 0 }], { FAKE_VIBE_OUTCOME: "usage_error" }).then((r) => r.message);
	assert.equal(message.stopReason, "error");
	assert.equal(message.errorMessage, "usage error");
	assert.equal(logs.filter((line) => line.includes("resolved config carries")).length, 0, "no config, no check");
});

test("a journal model that matches the launched model stays silent (D4)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	const { message } = await runTurn(t, [USER_ECHO, REPLY("the reply")], [{ role: "user", content: "hello", timestamp: 0 }], {
		FAKE_VIBE_META: JSON.stringify({ active_model: "mistral-large-4-0", input_tokens: 900, output_tokens: 49 }),
	});
	assert.equal(message.stopReason, "stop");
	assert.equal(logs.filter((line) => line.includes("model drift")).length, 0, "a matching model emits no diagnostic");
});

test("a journal model mismatch is diagnosed without failing the turn (D4)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	// New-session run: the comparison target is the --model alias.
	const { message } = await runTurn(t, [USER_ECHO, REPLY("the reply")], [{ role: "user", content: "hello", timestamp: 0 }], {
		FAKE_VIBE_META: JSON.stringify({ active_model: "zai-glm-5-3", input_tokens: 900, output_tokens: 49 }),
	});
	assert.equal(message.stopReason, "stop", "the mismatch never fails the turn");
	const drift = logs.filter((line) => line.includes("model drift"));
	assert.equal(drift.length, 1);
	assert.match(drift[0]!, /journal reports zai-glm-5-3, this run launched under mistral-large-4-0/);
});

test("a resumed run compares against the session's creating model (D4)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
	const driver = createDriver(t, [[USER_ECHO, REPLY("the resumed reply")]], {
		FAKE_VIBE_META: JSON.stringify({ active_model: "zai-glm-5-3", input_tokens: 900, output_tokens: 49 }),
	});
	const first = await driver.run([{ role: "user", content: "hello", timestamp: 0 }], { vibeSession: null, onVibeSession: driver.push });
	assert.equal(first.stopReason, "stop");
	const resumed = await driver.run([
		{ role: "user", content: "hello", timestamp: 0 },
		first,
		{ role: "user", content: "again", timestamp: 0 },
	], { vibeSession: { id: driver.reported[0]!, model: driver.model.id, thinking: null }, onVibeSession: driver.push });
	assert.equal(resumed.stopReason, "stop");
	const resumeDrift = logs.filter((line) => line.includes("model drift"));
	assert.equal(resumeDrift.length, 2, "both of the driver's runs diagnosed their mismatch");
	assert.match(resumeDrift[1]!, /journal reports zai-glm-5-3, this run launched under mistral-large-4-0/, "the resume names the creating model");
	assert.equal(valueOf(driver.calls[1]!.args, "--resume"), driver.reported[0], "the second run really resumed");
});

test("a journal without a resolved model skips the drift check (D4)", async (t) => {
	const logs: string[] = [];
	t.mock.method(console, "error", (...args: unknown[]) => { logs.push(String(args.map(String).join(" "))); });
	const { message } = await runTurn(t, [USER_ECHO, REPLY("the reply")], [{ role: "user", content: "hello", timestamp: 0 }], {
		FAKE_VIBE_META: JSON.stringify({ active_model: "", input_tokens: 900, output_tokens: 49 }),
	});
	assert.equal(message.stopReason, "stop");
	assert.equal(logs.filter((line) => line.includes("model drift")).length, 0, "an empty resolved model is nothing to compare");
});
