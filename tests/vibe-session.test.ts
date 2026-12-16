/**
 * Session identity (task 6.3): the chat record's vibeSessionId and its
 * creation-time thinking word (additive, migration-safe), the per-turn
 * session plan (--session-id fresh, --resume after, rotation on model
 * switch, thinking change or dead session), the binding derivation (the
 * chat's record id + thinking, the last vibe assistant's model), and the
 * server-side wrapper that injects them — the same wiring chat-handler
 * applies to the conversation engine.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	SimpleStreamOptions,
	StreamFunction,
	Tool,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

import { chatStore } from "../src/store/chats.ts";
import { PATHS } from "../config.ts";
import { VIBE_MODELS } from "../src/agent/vibe/provider.ts";
import {
	createVibeStreamFunction,
	planVibeSession,
	vibeSessionBinding,
	withVibeSession,
	type RunVibe,
	type VibeContainmentDirs,
	type VibeStreamOptions,
} from "../src/agent/vibe/stream.ts";

const FAKE_VIBE = fileURLToPath(new URL("./fixtures/vibe/fake-vibe.mjs", import.meta.url));
const CHAT_ID = "vibe-session-test-chat";
const ECHO_TOOL: Tool = { name: "echo", description: "Echoes text", parameters: { type: "object", properties: {} } };
const USER_ECHO = JSON.stringify({ fake: "user-echo" });
const REPLY = (text: string) => JSON.stringify({ fake: "reply", text });

const MODEL_A = VIBE_MODELS[0]!;
const MODEL_B = VIBE_MODELS[1]!;

type RunCall = { args: string[]; exited: Promise<number | null>; child: ChildProcessWithoutNullStreams };

type FakeRun = { runVibe: RunVibe; calls: RunCall[]; dirs: VibeContainmentDirs };

function createFakeRun(t: TestContext, scenarios: string[][]): FakeRun {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dirs: VibeContainmentDirs = { journals: join(dir, "journals"), runs: join(dir, "runs") };

	const calls: RunCall[] = [];
	const runVibe: RunVibe = (args, options) => {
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

function valueOf(args: string[], flag: string): string | null {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] ?? null : null;
}

async function collectEvents(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

function assistantOf(model: { api: Api; provider: string; id: string }, text: string): AssistantMessage {
	return {
		role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: 0,
	};
}

/** The chat-handler shape: the record's id and thinking word read fresh per
 * call, the wrapper's rotation callback standing in for saveVibeSession.
 * `initial` pre-seeds a record (the legacy-record test passes one without
 * the thinking field). */
function createSessionDriver(t: TestContext, scenarios: string[][], initial?: { id: string; thinking?: string | null }) {
	const fake = createFakeRun(t, scenarios);
	const raw = createVibeStreamFunction(fake.runVibe, fake.dirs);
	const reported: string[] = [];
	let record: { id: string; thinking?: string | null } | undefined = initial;
	const wrapped = withVibeSession(raw, {
		vibeSession: () => record,
		onSession: (id, thinking) => { record = { id, thinking }; reported.push(id); },
	});
	const run = async (model: Model<Api>, messages: Message[], options: { reasoning?: SimpleStreamOptions["reasoning"] } = {}): Promise<AssistantMessage> => {
		const context = normalizeContext({ systemPrompt: "You are a tutor.", messages, tools: [ECHO_TOOL] });
		const events = await collectEvents(wrapped(model, context, { sessionId: CHAT_ID, reasoning: options.reasoning }));
		const terminal = events.at(-1);
		assert.ok(terminal && (terminal.type === "done" || terminal.type === "error"), `turn ended with ${terminal?.type}`);
		return terminal.type === "done" ? terminal.message : terminal.error;
	};
	return { ...fake, reported, run, record: () => record };
}

// ─── the session plan (pure) ──────────────────────────────────────────────────

test("planVibeSession is tri-state: absent one-shot, null fresh, match resume, mismatch rotate", () => {
	assert.deepEqual(planVibeSession(undefined, MODEL_A.id, null), { mode: "one-shot" }, "no chat session: the CLI owns its id");

	const fresh = planVibeSession(null, MODEL_A.id, null);
	assert.equal(fresh.mode, "new", "a session chat with no session yet starts one");
	assert.match(fresh.mode === "new" ? fresh.id : "", /^[0-9a-f-]{36}$/u, "LearnHarness picks the UUID");

	assert.deepEqual(planVibeSession({ id: "s", model: MODEL_A.id, thinking: null }, MODEL_A.id, null), { mode: "resume", id: "s" });

	const rotated = planVibeSession({ id: "s", model: MODEL_A.id, thinking: null }, MODEL_B.id, null);
	assert.equal(rotated.mode, "new", "the CLI rejects a model switch on resume: rotate");
	assert.notEqual(rotated.mode === "new" ? rotated.id : "", "s");
});

test("a thinking-word mismatch rotates exactly like a model switch; a legacy record rotates once", () => {
	const rotated = planVibeSession({ id: "s", model: MODEL_A.id, thinking: "high" }, MODEL_A.id, "low");
	assert.equal(rotated.mode, "new", "the CLI accepts --thinking only on a new session: a changed level rotates");
	assert.notEqual(rotated.mode === "new" ? rotated.id : "", "s");

	assert.deepEqual(
		planVibeSession({ id: "s", model: MODEL_A.id, thinking: "low" }, MODEL_A.id, "low"),
		{ mode: "resume", id: "s" },
		"an unchanged word resumes — including null (no flag) matching null",
	);

	// A record written before the thinking field existed carries no word: the
	// creation-time level is unknown, so the first such turn rotates once and
	// the rotation callback re-anchors the record.
	const legacy = planVibeSession({ id: "s", model: MODEL_A.id }, MODEL_A.id, null);
	assert.equal(legacy.mode, "new", "a legacy record's creation word is unknown: rotate once");
	assert.deepEqual(
		planVibeSession({ id: "s", model: MODEL_A.id, thinking: null }, MODEL_A.id, null),
		{ mode: "resume", id: "s" },
		"after the re-anchor the session resumes again",
	);
});

test("vibeSessionBinding takes the chat's id and thinking word plus the last vibe assistant's model", () => {
	const vibeAssistant = assistantOf(MODEL_A, "prior answer");
	const otherAssistant = assistantOf({ ...MODEL_A, provider: "openrouter", id: "other-model" }, "not a vibe turn");

	assert.equal(vibeSessionBinding(undefined, null, [user("q")]), null, "no persisted session id");
	assert.equal(vibeSessionBinding("s", null, [user("q")]), null, "no vibe assistant yet: the first turn starts fresh");
	assert.deepEqual(
		vibeSessionBinding("s", "high", [user("q"), vibeAssistant]),
		{ id: "s", model: MODEL_A.id, thinking: "high" },
		"the record's creation-time word rides the binding",
	);
	assert.deepEqual(
		vibeSessionBinding("s", null, [user("q"), vibeAssistant, user("r"), otherAssistant]),
		{ id: "s", model: MODEL_A.id, thinking: null },
		"a later non-vibe assistant never shadows the vibe session's model",
	);
	assert.deepEqual(
		vibeSessionBinding("s", undefined, [user("q"), vibeAssistant, { role: "toolResult", toolCallId: "c", toolName: "echo", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 0 }]),
		{ id: "s", model: MODEL_A.id, thinking: undefined },
		"side markers are never assistants; a legacy record's word stays undefined",
	);
});

// ─── the wrapper (chat-handler's wiring shape) ────────────────────────────────

test("withVibeSession injects the derived binding for vibe models", () => {
	const captured: { options: SimpleStreamOptions | undefined }[] = [];
	const inner: StreamFunction<Api, SimpleStreamOptions> = (_model, _context, options) => {
		captured.push({ options });
		return createAssistantMessageEventStream();
	};
	const vibeAssistant = assistantOf(MODEL_A, "prior answer");
	const context = normalizeContext({ systemPrompt: "s", messages: [user("q"), vibeAssistant, user("next")], tools: [] });

	let persisted: { id: string; thinking: string | null } | undefined;
	const wrapped = withVibeSession(inner, {
		vibeSession: () => ({ id: "record-session", thinking: "high" }),
		onSession: (id, thinking) => { persisted = { id, thinking }; },
	});
	wrapped(MODEL_A, context, { sessionId: CHAT_ID });

	const options = captured[0]!.options as VibeStreamOptions;
	assert.deepEqual(options.vibeSession, { id: "record-session", model: MODEL_A.id, thinking: "high" }, "derived from the record id + thinking word + the last vibe assistant");
	assert.equal(typeof options.onVibeSession, "function");
	options.onVibeSession!("rotated-uuid", "low");
	assert.deepEqual(persisted, { id: "rotated-uuid", thinking: "low" }, "the rotation callback routes the id and the session's thinking word to the record");
	assert.equal(options.sessionId, CHAT_ID, "caller options survive");
});

test("withVibeSession passes non-vibe models through untouched", () => {
	const captured: { options: SimpleStreamOptions | undefined }[] = [];
	const inner: StreamFunction<Api, SimpleStreamOptions> = (_model, _context, options) => {
		captured.push({ options });
		return createAssistantMessageEventStream();
	};
	const other: Model<Api> = { ...MODEL_A, api: "openrouter", provider: "openrouter", id: "other" };
	const context = normalizeContext({ systemPrompt: "s", messages: [user("q")], tools: [] });

	const wrapped = withVibeSession(inner, { vibeSession: () => ({ id: "record-session", thinking: null }), onSession: () => {} });
	wrapped(other, context, { sessionId: CHAT_ID });

	assert.equal(captured.length, 1);
	assert.equal("vibeSession" in captured[0]!.options!, false, "no session flags leak into other providers");
	assert.equal(captured[0]!.options!.sessionId, CHAT_ID);
});

// ─── the record (store round-trip) ────────────────────────────────────────────

test("the chat record carries the vibe session id and creation thinking word additively", () => {	const record = chatStore.createChat("vibe session identity test");
	try {
		assert.equal(record.vibeSessionId, undefined, "records start without a vibe session (old records read the same)");
		chatStore.saveVibeSession(record.id, "uuid-first", "high");
		assert.equal(chatStore.getChat(record.id)?.vibeSessionId, "uuid-first");
		assert.equal(chatStore.getChat(record.id)?.vibeSessionThinking, "high");
		chatStore.saveVibeSession(record.id, "uuid-rotated", null);
		assert.equal(chatStore.getChat(record.id)?.vibeSessionId, "uuid-rotated", "a rotation replaces the id");
		assert.equal(chatStore.getChat(record.id)?.vibeSessionThinking, null, "a rotation replaces the word (null = created without the flag)");
	} finally {
		chatStore.deleteChat(record.id);
	}
});

// ─── the four scenarios (stream level, through the wrapper) ───────────────────

test("the first vibe turn starts the session and later turns resume it", async (t) => {
	const driver = createSessionDriver(t, [
		[USER_ECHO, REPLY("first answer")],
		[USER_ECHO, REPLY("second answer")],
	]);

	const first = await driver.run(MODEL_A, [user("first turn input")]);
	assert.equal(first.stopReason, "stop");
	assert.equal(valueOf(driver.calls[0]!.args, "--session-id"), driver.reported[0], "the chat's fresh session id rides the flag");

	const second = await driver.run(MODEL_A, [user("first turn input"), first, user("second turn input")]);
	assert.equal(second.stopReason, "stop");
	const args = driver.calls[1]!.args;
	assert.equal(valueOf(args, "--resume"), driver.reported[0]);
	assert.equal(valueOf(args, "--session-id"), null);
	assert.equal(valueOf(args, "--thinking"), null, "resumed turns carry no thinking flag: the CLI pins the session's word");
	assert.equal(valueOf(args, "-p"), "second turn input", "resumed turns send only the new input");
	assert.equal(driver.reported.length, 1, "no rotation happened");
});

test("a model switch rotates to a fresh session and replays the record", async (t) => {
	const driver = createSessionDriver(t, [
		[USER_ECHO, REPLY("first answer")],
		[USER_ECHO, REPLY("switched answer")],
	]);

	const first = await driver.run(MODEL_A, [user("first turn input")]);
	assert.ok(driver.reported[0]);

	const second = await driver.run(MODEL_B, [user("first turn input"), first, user("switched question")]);
	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "switched answer" }]);

	assert.equal(driver.calls.length, 2);
	const args = driver.calls[1]!.args;
	assert.equal(valueOf(args, "--session-id"), driver.reported[1], "the rotation mints a new session");
	assert.notEqual(driver.reported[1], driver.reported[0]);
	assert.equal(valueOf(args, "--resume"), null);
	assert.equal(valueOf(args, "--model"), MODEL_B.id, "a fresh session pins the switched model");
	const prompt = valueOf(args, "-p")!;
	assert.match(prompt, /\[user\][\s\S]*first turn input/u, "full-context composition");
	assert.match(prompt, /\[assistant\][\s\S]*first answer/u);
	assert.match(prompt, /switched question/u);
});

test("a dead session recovers by rotating with the whole record replayed", async (t) => {
	const driver = createSessionDriver(t, [
		[USER_ECHO, REPLY("first answer")],
		[USER_ECHO, REPLY("recovered answer")],
	]);

	const first = await driver.run(MODEL_A, [user("first turn input")]);
	// The CLI's session storage lost the chat's session (the resume target):
	// the fixture's state lives under the journals containment dir.
	rmSync(join(driver.dirs.journals, `${driver.reported[0]}.json`), { force: true });

	const second = await driver.run(MODEL_A, [user("first turn input"), first, user("after the loss")]);
	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "recovered answer" }]);

	assert.equal(driver.calls.length, 3, "the chat's first run, the failed resume, and the recovery run");
	assert.equal(valueOf(driver.calls[1]!.args, "--resume"), driver.reported[0], "the turn first tried the recorded session");
	const args = driver.calls[2]!.args;
	assert.equal(valueOf(args, "--session-id"), driver.reported[1], "the recovery starts a fresh session");
	assert.notEqual(driver.reported[1], driver.reported[0]);
	const prompt = valueOf(args, "-p")!;
	assert.match(prompt, /\[user\][\s\S]*first turn input/u, "the recovery replays the whole record");
	assert.match(prompt, /\[assistant\][\s\S]*first answer/u);
	assert.match(prompt, /after the loss/u);
});

test("a thinking-level change rotates to a fresh session created under the new word", async (t) => {
	const driver = createSessionDriver(t, [
		[USER_ECHO, REPLY("first answer")],
		[USER_ECHO, REPLY("deeper answer")],
	]);

	const first = await driver.run(MODEL_A, [user("first turn input")], { reasoning: "high" });
	assert.equal(valueOf(driver.calls[0]!.args, "--thinking"), "high", "the fresh session is created under the level's word");
	assert.ok(driver.reported[0]);

	const second = await driver.run(MODEL_A, [user("first turn input"), first, user("deeper question")], { reasoning: "low" });
	assert.equal(second.stopReason, "stop");

	assert.equal(driver.calls.length, 2);
	const args = driver.calls[1]!.args;
	assert.equal(valueOf(args, "--session-id"), driver.reported[1], "the thinking change rotates to a fresh session");
	assert.notEqual(driver.reported[1], driver.reported[0]);
	assert.equal(valueOf(args, "--resume"), null);
	assert.equal(valueOf(args, "--thinking"), "low", "the fresh session is created under the new word");
	const prompt = valueOf(args, "-p")!;
	assert.match(prompt, /\[user\][\s\S]*first turn input/u, "the rotation replays the whole record, like a model switch");
	assert.match(prompt, /deeper question/u);
});

test("a resumed turn never sends --thinking, even when the level maps to a word", async (t) => {
	// mistral-medium-latest maps LH "off" to the CLI word "none" (D6): before
	// the fix, every resume of such a session carried --thinking none and the
	// real CLI rejected it with "--thinking only applies to a new session".
	const driver = createSessionDriver(t, [
		[USER_ECHO, REPLY("first answer")],
		[USER_ECHO, REPLY("second answer")],
	]);

	const first = await driver.run(MODEL_B, [user("first turn input")]);
	assert.equal(valueOf(driver.calls[0]!.args, "--thinking"), "none", "the fresh session carries the off level's word");

	const second = await driver.run(MODEL_B, [user("first turn input"), first, user("second turn input")]);
	assert.equal(second.stopReason, "stop");
	assert.equal(valueOf(driver.calls[1]!.args, "--resume"), driver.reported[0], "the unchanged word resumes");
	assert.equal(valueOf(driver.calls[1]!.args, "--thinking"), null, "resumed turns carry no thinking flag");
	assert.equal(driver.reported.length, 1, "no rotation happened");
});

test("a legacy record without the thinking field rotates once and re-anchors", async (t) => {
	const driver = createSessionDriver(t, [
		[USER_ECHO, REPLY("rotated answer")],
		[USER_ECHO, REPLY("resumed answer")],
	], { id: "legacy-session" });
	const first = assistantOf(MODEL_A, "prior answer");

	const second = await driver.run(MODEL_A, [user("q"), first, user("next")]);
	assert.equal(second.stopReason, "stop");

	assert.equal(driver.calls.length, 1);
	const args = driver.calls[0]!.args;
	assert.equal(valueOf(args, "--session-id"), driver.reported[0], "the legacy binding's unknown creation word rotates to a fresh session");
	assert.notEqual(driver.reported[0], "legacy-session");
	assert.equal(valueOf(args, "--thinking"), null, "the new session is created under the current word (off → no flag on this model)");
	assert.equal(driver.record()?.thinking, null, "the rotation re-anchors the record with the current word");

	const third = await driver.run(MODEL_A, [user("q"), first, user("next"), second, user("again")]);
	assert.equal(third.stopReason, "stop");
	assert.equal(valueOf(driver.calls[1]!.args, "--resume"), driver.reported[0], "after the re-anchor the session resumes again");
	assert.equal(driver.reported.length, 1, "no second rotation");
});

test("the vibe session binding commits by rename only (D5): a held rename throws, never falls back in place", (t) => {
	const record = chatStore.createChat("vibe session atomic write test");
	try {
		chatStore.saveVibeSession(record.id, "uuid-before", "high");
		const file = join(PATHS.chats, `${record.id}.json`);
		const before = readFileSync(file, "utf8");
		// Model a Windows sharing violation that outlasts retries: the same
		// modeled hold the antigravity settlement tests use.
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { value: "win32" });
		t.after(() => Object.defineProperty(process, "platform", platform));
		const rename = fs.renameSync;
		t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
			if (args[1] === file) throw Object.assign(new Error("fixture sharing violation"), { code: "EPERM" });
			return rename(...args);
		});
		t.mock.method(console, "warn", () => {});
		assert.throws(() => chatStore.saveVibeSession(record.id, "uuid-rotated", null), { code: "EPERM" }, "the write fails loudly instead of tearing the record in place");
		assert.equal(readFileSync(file, "utf8"), before, "the held record is unchanged");
		assert.equal(chatStore.getChat(record.id)?.vibeSessionId, "uuid-before", "the read side still sees the whole record");
	} finally {
		chatStore.deleteChat(record.id);
	}
});
