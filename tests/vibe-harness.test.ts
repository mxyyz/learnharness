/**
 * Launch wiring (task 6.1): the stream spawns the CLI with design D2's
 * invocation — flags, containment env, temp per-turn cwd, pinned system
 * prompt — asserted against what fake-vibe records (FAKE_VIBE_INVOCATION)
 * and what the harness itself passed to the spawn.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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

import { authEnvRecord } from "../src/core/auth-env.ts";
import { VIBE_MODELS } from "../src/agent/vibe/provider.ts";
import {
	createVibeStreamFunction,
	VIBE_TIME_LIMIT_SECONDS,
	WAIT_TOOL_RULE,
	withWaitRule,
	type VibeContainmentDirs,
	type VibeStreamOptions,
	type RunVibe,
} from "../src/agent/vibe/stream.ts";

const FAKE_VIBE = fileURLToPath(new URL("./fixtures/vibe/fake-vibe.mjs", import.meta.url));
const CHAT_ID = "vibe-harness-test-chat";
const ECHO_TOOL: Tool = { name: "echo", description: "Echoes text", parameters: { type: "object", properties: {} } };
const USER_ECHO = JSON.stringify({ fake: "user-echo" });
const REPLY = (text: string) => JSON.stringify({ fake: "reply", text });

type RunCall = {
	args: string[];
	cwd: string;
	cwdEntries: string[];
	env: NodeJS.ProcessEnv;
	systemPrompt: string;
	socketExisted: boolean;
	invocation?: Record<string, unknown>;
	exited: Promise<number | null>;
	child: ChildProcessWithoutNullStreams;
};

type FakeRun = { runVibe: RunVibe; calls: RunCall[]; dirs: VibeContainmentDirs };

/** Twin of claude-code-stream's createFakeRun: one spawn of fake-vibe per
 * runVibe call, capturing argv/env/cwd/file modes; FAKE_VIBE_INVOCATION
 * captures what the CLI itself recorded on each spawn. */
function createFakeRun(t: TestContext, scenario: string[], extraEnv: Record<string, string> = {}): FakeRun {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-harness-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dirs: VibeContainmentDirs = { journals: join(dir, "journals"), runs: join(dir, "runs") };

	const scenarioFile = join(dir, "scenario.jsonl");
	writeFileSync(scenarioFile, `${scenario.join("\n")}\n`);

	const calls: RunCall[] = [];
	const runVibe: RunVibe = (args, options) => {
		const invocationFile = join(dir, `invocation-${calls.length}.json`);
		const child = spawn(process.execPath, [FAKE_VIBE, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_VIBE_SCENARIO: scenarioFile, FAKE_VIBE_INVOCATION: invocationFile, ...extraEnv },
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
		t.after(() => child.kill("SIGKILL"));
		const socket = valueOf(args, "--agent-socket");
		const exited = onceExit(child);
		calls.push({
			args,
			cwd: options.cwd,
			cwdEntries: readdirSync(options.cwd),
			env: options.env,
			systemPrompt: readFileSync(valueOf(args, "--system-prompt-file")!, "utf8"),
			socketExisted: socket !== null && existsSync(socket),
			exited,
			child,
		});
		// The CLI writes its own capture during the run; read it once settled
		// (the promise is attached at spawn — re-listening after exit never
		// fires).
		void exited.then(() => {
			try {
				calls[calls.length - 1]!.invocation = JSON.parse(readFileSync(invocationFile, "utf8")) as Record<string, unknown>;
			} catch { /* a raw-exit scenario writes none */ }
		});
		return child;
	};
	return { runVibe, calls, dirs };
}

function onceExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
	return new Promise((resolve) => child.once("exit", (code) => resolve(code)));
}

function valueOf(args: string[], flag: string): string | null {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] ?? null : null;
}

function getModel() {
	const model = VIBE_MODELS[0];
	assert.ok(model);
	return model;
}

async function collectEvents(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

async function runTurn(
	t: TestContext,
	scenario: string[],
	messages: Message[],
	options?: VibeStreamOptions,
): Promise<{ message: AssistantMessage; calls: RunCall[] }> {
	const { runVibe, calls, dirs } = createFakeRun(t, scenario);
	const model = getModel();
	const context = normalizeContext({ systemPrompt: "You are a tutor.", messages, tools: [ECHO_TOOL] });
	// The registered stream speaks SimpleStreamOptions; the extended options
	// (vibeSession/onVibeSession) ride the same object through the subtype.
	const streamFn: StreamFunction<Api, VibeStreamOptions> = createVibeStreamFunction(runVibe, dirs);
	const events = await collectEvents(streamFn(model, context, { sessionId: CHAT_ID, ...options }));
	const terminal = events.at(-1);
	assert.ok(terminal && (terminal.type === "done" || terminal.type === "error"), `turn ended with ${terminal?.type}`);
	return { message: terminal.type === "done" ? terminal.message : terminal.error, calls };
}

test("a fresh session turn spawns design D2's invocation", async (t) => {
	const reported: string[] = [];
	const { message, calls } = await runTurn(t, [USER_ECHO, REPLY("sockets carry bytes")], [{ role: "user", content: "teach me sockets", timestamp: 0 }], {
		vibeSession: null,
		onVibeSession: (id) => reported.push(id),
		reasoning: "low",
	});

	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [{ type: "text", text: "sockets carry bytes" }]);
	assert.deepEqual(message.usage, { input: 12, output: 34, cacheRead: 0, cacheWrite: 0, totalTokens: 46, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

	assert.equal(calls.length, 1, "one spawn for one turn");
	const [call] = calls;
	assert.ok(call);
	const { args, env } = call;

	assert.equal(valueOf(args, "-p"), "teach me sockets");
	assert.equal(valueOf(args, "--output"), "streaming");
	assert.equal(valueOf(args, "--model"), "mistral-large-4-0");
	assert.equal(valueOf(args, "--thinking"), "low");
	assert.equal(valueOf(args, "--time-limit"), String(VIBE_TIME_LIMIT_SECONDS));
	assert.equal(valueOf(args, "--approval-policy"), "ask");
	assert.equal(valueOf(args, "--session-id"), reported[0], "the reported fresh session id rides the flag");
	assert.match(reported[0] ?? "", /^[0-9a-f-]{36}$/u, "a UUID");
	assert.equal(valueOf(args, "--resume"), null);
	assert.ok(call.socketExisted, "the agent-socket exists before spawn");
	assert.ok(call.cwd.startsWith(join(tmpdir(), "vibe-cwd-")), "temp per-turn cwd");
	assert.deepEqual(call.cwdEntries, [], "the cwd is a fresh empty dir");
	assert.equal(call.systemPrompt, withWaitRule("You are a tutor."));
	assert.ok(call.systemPrompt!.includes(WAIT_TOOL_RULE), "the wait rule rides the pinned prompt");
	assert.equal((statSync(valueOf(args, "--system-prompt-file")!).mode & 0o777), 0o600, "the pinned prompt file is private");
	assert.ok(valueOf(args, "--output-dir")?.includes("run-"), "per-run output dir");
});

test("containment env reaches the CLI and stays under the LH data dir seam", async (t) => {
	const { calls } = await runTurn(t, [USER_ECHO, REPLY("ok")], [{ role: "user", content: "hello", timestamp: 0 }], { vibeSession: null });
	const { env } = calls[0]!;

	assert.equal(env.VIBE_SESSION_LOGGING__SAVE_DIR?.endsWith("/journals"), true);
	assert.equal(env.VIBE_SESSION_LOGGING__SESSION_PREFIX, "learnharness");
	assert.equal(env.VIBE_ENABLE_TELEMETRY, "0");
	assert.equal(env.VIBE_ENABLE_UPDATE_CHECKS, "0");
	assert.equal(env.VIBE_ENABLE_AUTO_APPROVE, "0", "the yolo safety level is unavailable to our sessions (D3's clamp)");
	assert.equal(env.NODE_ENV, "test");

	// What the CLI itself recorded agrees with what the harness passed.
	await calls[0]!.exited;
	const invocation = calls[0]!.invocation as { env?: { prefix?: string; telemetry?: string; saveDir?: string; autoApprove?: string }; flags?: Record<string, unknown> };
	assert.equal(invocation.env?.prefix, "learnharness");
	assert.equal(invocation.env?.telemetry, "0");
	assert.ok(invocation.env?.saveDir?.endsWith("/journals"));
	assert.equal(invocation.env?.autoApprove, "0", "the CLI saw the clamp too");
	assert.equal(invocation.flags?.approvalPolicy, "ask");
});

test("a resumed session continues the chat's session id without --model", async (t) => {
	const { runVibe, calls, dirs } = createFakeRun(t, [USER_ECHO, REPLY("first answer")]);
	const model = getModel();
	const context = normalizeContext({ systemPrompt: "You are a tutor.", messages: [{ role: "user", content: "first turn input", timestamp: 0 }], tools: [ECHO_TOOL] });
	const reported: string[] = [];

	const streamFunction: StreamFunction<Api, VibeStreamOptions> = createVibeStreamFunction(runVibe, dirs);
	const first = await collectEvents(streamFunction(model, context, { sessionId: CHAT_ID, vibeSession: null, onVibeSession: (id) => reported.push(id) }));
	assert.ok(first.at(-1)?.type === "done");

	const second = await collectEvents(streamFunction(model, normalizeContext({
		systemPrompt: "You are a tutor.",
		messages: [
			{ role: "user", content: "first turn input", timestamp: 0 },
			{ role: "assistant", content: [{ type: "text", text: "first answer" }], timestamp: 0, ...messageStamps(model) },
			{ role: "user", content: "second turn input", timestamp: 0 },
		],
		tools: [ECHO_TOOL],
	}), { sessionId: CHAT_ID, vibeSession: { id: reported[0]!, model: model.id, thinking: null } }));
	assert.ok(second.at(-1)?.type === "done");

	assert.equal(calls.length, 2);
	const resumeArgs = calls[1]!.args;
	assert.equal(valueOf(resumeArgs, "--resume"), reported[0]);
	assert.equal(valueOf(resumeArgs, "--model"), null, "the CLI pins the session's model");
	assert.equal(valueOf(resumeArgs, "--thinking"), null, "the CLI pins the session's thinking word");
	assert.equal(valueOf(resumeArgs, "--session-id"), null);
	assert.equal(valueOf(resumeArgs, "-p"), "second turn input", "resumed turns send only the new input");
	assert.equal(reported.length, 1, "no new session was minted");
});

test("a one-shot run passes no session flags at all", async (t) => {
	const reported: string[] = [];
	const { message, calls } = await runTurn(t, [USER_ECHO, REPLY("one shot")], [{ role: "user", content: "one-shot payload", timestamp: 0 }], {
		onVibeSession: (id) => reported.push(id),
	});

	assert.equal(message.stopReason, "stop");
	assert.equal(valueOf(calls[0]!.args, "--session-id"), null);
	assert.equal(valueOf(calls[0]!.args, "--resume"), null);
	assert.deepEqual(reported, [], "the CLI owns its session id");
	assert.equal(valueOf(calls[0]!.args, "-p"), "one-shot payload");
});

test("thinking maps to the model's exact words; a model without the level omits the flag", async (t) => {
	const high = await runTurn(t, [USER_ECHO, REPLY("ok")], [{ role: "user", content: "hi", timestamp: 0 }], { vibeSession: null, reasoning: "high" });
	assert.equal(valueOf(high.calls[0]!.args, "--thinking"), "high");

	// mistral-large-4-0 has no "none": LH off omits the flag (D6).
	const off = await runTurn(t, [USER_ECHO, REPLY("ok")], [{ role: "user", content: "hi", timestamp: 0 }], { vibeSession: null });
	assert.equal(valueOf(off.calls[0]!.args, "--thinking"), null);
});

test("a harness-marked Mistral BYOK key never reaches the CLI", async (t) => {
	const { fillGap } = authEnvRecord();
	fillGap.add("MISTRAL_API_KEY");
	process.env.MISTRAL_API_KEY = "sk-must-not-leak";
	t.after(() => {
		delete process.env.MISTRAL_API_KEY;
		fillGap.delete("MISTRAL_API_KEY");
	});

	// The fixture's containment tripwire exits 2 (no export) if the key leaks;
	// a clean reply proves externalCliEnv stripped it before the spawn.
	const { message } = await runTurn(t, [USER_ECHO, REPLY("clean")], [{ role: "user", content: "hi", timestamp: 0 }], { vibeSession: null });
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [{ type: "text", text: "clean" }]);
});

/** Minimal native assistant stamps for transcript-style contexts. */
function messageStamps(model: Model<Api>) {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
	};
}
