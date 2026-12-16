/**
 * Drives tests/fixtures/vibe/fake-vibe.mjs directly (task 4.1's verify):
 * spawn semantics and --version, the D2 invocation capture, the agent-socket
 * client handshake (protocolVersion echo), a held call, the -32002 abort,
 * --session-id/--resume continuity, the spike-verbatim usage errors, the
 * containment tripwires, and the env-knob outcome table.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const FAKE_VIBE = fileURLToPath(new URL("./fixtures/vibe/fake-vibe.mjs", import.meta.url));
const RUN_TIMEOUT_MS = 8000;
const CAPTURE_VARS = { prompt: "FAKE_VIBE_PROMPT", systemPrompt: "FAKE_VIBE_SYSTEM_PROMPT", invocation: "FAKE_VIBE_INVOCATION" } as const;

type RpcRequest = { id: number; method: string; params: any };
type RpcReply = { result?: unknown; error?: { code: number; message: string } } | null;

/** A stand-in for the task-5 bridge: a loopback Unix socket answering one
 * JSON-RPC line per connection. A `null` reply holds the connection. */
async function createSocketHost(t: TestContext, handle: (request: RpcRequest) => Promise<RpcReply>) {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-sock-"));
	chmodSync(dir, 0o700);
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sockPath = join(dir, "agent.sock");
	const requests: RpcRequest[] = [];
	const server = createServer((conn) => {
		let buffer = "";
		conn.on("data", (chunk) => {
			buffer += String(chunk);
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			const request = JSON.parse(line) as RpcRequest;
			requests.push(request);
			void handle(request).then((reply) => {
				if (reply !== null) conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })}\n`);
			});
		});
	});
	server.listen(sockPath);
	t.after(() => server.close());
	await once(server, "listening");
	return { sockPath, requests };
}

interface RunOptions {
	/** Raw argv override (e.g. ["--version"]); skips the D2 builder. */
	argv?: string[];
	prompt?: string;
	systemPrompt?: string;
	sessionId?: string;
	resume?: string;
	agentSocket?: string;
	model?: string;
	thinking?: string;
	timeLimit?: string;
	extraArgs?: string[];
	scenario?: string[];
	env?: Record<string, string | undefined>;
	captures?: Array<keyof typeof CAPTURE_VARS>;
}

function runFakeVibe(t: TestContext, options: RunOptions) {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-fixture-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saveDir = join(dir, "journals");

	const childEnv: NodeJS.ProcessEnv = {
		NODE_ENV: process.env.NODE_ENV,
		VIBE_SESSION_LOGGING__SAVE_DIR: saveDir,
		VIBE_SESSION_LOGGING__SESSION_PREFIX: "learnharness",
		VIBE_ENABLE_TELEMETRY: "0",
		VIBE_ENABLE_UPDATE_CHECKS: "0",
		...options.env,
	};
	for (const [name, value] of Object.entries(childEnv)) {
		if (value === undefined) delete childEnv[name];
	}

	const outputDir = join(dir, "run-out");
	const systemPromptFile = join(dir, "system-prompt.md");
	writeFileSync(systemPromptFile, options.systemPrompt ?? "You are a pinned teaching agent.");
	// A resumed session pins its model: --model on --resume is a usage error,
	// so the resume argv omits both --model and --thinking unless explicit.
	const resuming = options.resume !== undefined;
	const argv = options.argv ?? [
		"-p", options.prompt ?? "hello harness",
		"--output", "streaming",
		"--output-dir", outputDir,
		...(options.model !== undefined || !resuming ? ["--model", options.model ?? "mistral-large-4-0"] : []),
		...(options.thinking !== undefined || !resuming ? ["--thinking", options.thinking ?? "low"] : []),
		"--time-limit", options.timeLimit ?? "2100",
		"--approval-policy", "ask",
		"--system-prompt-file", systemPromptFile,
		...(options.sessionId !== undefined ? ["--session-id", options.sessionId] : []),
		...(options.resume !== undefined ? ["--resume", options.resume] : []),
		...(options.agentSocket !== undefined ? ["--agent-socket", options.agentSocket] : []),
		...(options.extraArgs ?? []),
	];

	if (options.scenario !== undefined) {
		const scenarioFile = join(dir, "scenario.jsonl");
		writeFileSync(scenarioFile, `${options.scenario.join("\n")}\n`);
		childEnv.FAKE_VIBE_SCENARIO = scenarioFile;
	}
	const capture: { prompt?: string; systemPrompt?: string; invocation?: string } = {};
	for (const kind of options.captures ?? []) {
		capture[kind] = join(dir, `capture-${kind}.txt`);
		childEnv[CAPTURE_VARS[kind]] = capture[kind]!;
	}

	const child = spawn(process.execPath, [FAKE_VIBE, ...argv], { env: childEnv, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
	t.after(() => child.kill("SIGKILL"));
	let out = "";
	let err = "";
	child.stdout.on("data", (chunk) => { out += String(chunk); });
	child.stderr.on("data", (chunk) => { err += String(chunk); });
	const exit = once(child, "exit", { signal: AbortSignal.timeout(RUN_TIMEOUT_MS) })
		.then(([code, signal]) => ({ code: code as number | null, signal: signal as string | null }));

	return {
		child,
		dir,
		stdoutText: () => out,
		stderrText: () => err,
		exit,
		capture,
		exportPath: options.argv !== undefined ? "" : join(outputDir, "export.json"),
	};
}

async function until(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		assert.ok(Date.now() < deadline, "condition not met in time");
		await sleep(10);
	}
}

test("--version prints the binary version and exits 0", async (t) => {
	const first = runFakeVibe(t, { argv: ["--version"] });
	assert.deepEqual(await first.exit, { code: 0, signal: null });
	assert.equal(first.stdoutText().trim(), "vibe 3.2.3");

	const older = runFakeVibe(t, { argv: ["--version"], env: { FAKE_VIBE_VERSION: "vibe 3.2.2" } });
	assert.deepEqual(await older.exit, { code: 0, signal: null });
	assert.equal(older.stdoutText().trim(), "vibe 3.2.2");
});

test("a finished run streams the user echo and assistant message, then writes a zero-cost export", async (t) => {
	const sessionId = randomUUID();
	const systemPrompt = "You are a pinned teaching agent for LearnHarness.";
	const run = runFakeVibe(t, {
		prompt: "teach me sockets",
		systemPrompt,
		sessionId,
		scenario: [JSON.stringify({ fake: "user-echo" }), JSON.stringify({ fake: "reply", text: "sockets carry bytes" })],
		captures: ["prompt", "systemPrompt", "invocation"],
	});
	assert.deepEqual(await run.exit, { code: 0, signal: null });

	const entries = run.stdoutText().trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(entries.length, 2);
	const [echo, assistant] = entries;
	assert.equal(echo.type, "message");
	assert.equal(echo.role, "user");
	assert.equal(echo.source, "turn_start");
	assert.equal(echo.inputEntryId, null);
	assert.deepEqual(echo.content, [{ type: "text", text: "teach me sockets" }]);
	assert.equal(echo.sessionId, sessionId);
	assert.equal(assistant.type, "message");
	assert.equal(assistant.role, "assistant");
	assert.equal(assistant.source, "harness");
	assert.deepEqual(assistant.content, [{ type: "text", text: "sockets carry bytes" }]);
	assert.deepEqual(assistant.outcome, { type: "committed" });
	assert.equal(assistant.sessionId, sessionId);
	assert.equal(assistant.inputEntryId, echo.id);

	assert.deepEqual(JSON.parse(readFileSync(run.exportPath, "utf8")), {
		outcome: "finished", stop_reason: null, error: null, session_id: sessionId,
		usage: { input_tokens: 12, output_tokens: 34, cached_input_tokens: 0, total_tokens: 46 },
		cost_usd: 0, steps: 1,
	});

	assert.equal(readFileSync(run.capture.prompt!, "utf8"), "teach me sockets");
	assert.equal(readFileSync(run.capture.systemPrompt!, "utf8"), systemPrompt);
	const invocation = JSON.parse(readFileSync(run.capture.invocation!, "utf8"));
	assert.deepEqual(invocation.argv.slice(0, 2), ["-p", "teach me sockets"]);
	assert.equal(invocation.flags.model, "mistral-large-4-0");
	assert.equal(invocation.flags.thinking, "low");
	assert.equal(invocation.flags.timeLimit, "2100");
	assert.equal(invocation.flags.approvalPolicy, "ask");
	assert.equal(invocation.flags.sessionId, sessionId);
	assert.equal(invocation.flags.resume, null);
	assert.equal(invocation.flags.agentSocket, null);
	assert.equal(invocation.flags.systemPromptFile, invocation.argv[invocation.argv.indexOf("--system-prompt-file") + 1]);
	assert.equal(invocation.systemPromptHash, createHash("sha256").update(systemPrompt).digest("hex"));
});

test("the agent-socket handshake echoes protocolVersion and a held call holds the run", async (t) => {
	const sessionId = randomUUID();
	const host = await createSocketHost(t, async (request) => {
		if (request.method === "agent/initialize") {
			return { result: { protocolVersion: request.params.protocolVersion, tools: [{ namespace: "lh", name: "echo", description: "Echoes text.", inputSchema: { type: "object" }, modelAccess: "direct", defaultPermission: "always" }], toolTimeoutSeconds: 1800 } };
		}
		await sleep(250); // the host does not answer yet: the call is held
		return { result: { output: `ECHO:${request.params.input.text}` } };
	});
	const run = runFakeVibe(t, {
		prompt: "call the echo tool",
		sessionId,
		agentSocket: host.sockPath,
		scenario: [
			JSON.stringify({ fake: "user-echo" }),
			JSON.stringify({ fake: "call-tool", name: "lh.echo", input: { text: "hi" } }),
			JSON.stringify({ fake: "reply" }),
		],
	});

	await until(() => host.requests.length === 2);
	assert.equal(run.child.exitCode, null, "the run must wait on the held call");
	await sleep(100);
	assert.equal(run.child.exitCode, null, "the run must still be waiting mid-hold");

	assert.deepEqual(await run.exit, { code: 0, signal: null });
	const [init, call] = host.requests;
	assert.ok(init && call, "handshake and call both arrived");
	assert.equal(init.method, "agent/initialize");
	assert.deepEqual({ protocolVersion: init.params.protocolVersion, vibeVersion: init.params.vibeVersion }, { protocolVersion: 2, vibeVersion: "3.2.3" });
	assert.equal(call.method, "tools/call");
	assert.equal(call.params.name, "lh.echo");
	assert.deepEqual(call.params.input, { text: "hi" });
	assert.equal(call.params.caller.sessionId, sessionId);
	assert.equal(typeof call.params.callbackId, "string");
	assert.equal(typeof call.params.toolCallId, "string");

	const assistant = run.stdoutText().trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.role === "assistant");
	assert.ok(assistant, "an assistant message streamed");
	assert.deepEqual(assistant.content, [{ type: "text", text: "ECHO:hi" }]);
});

test("a -32002 reply aborts the run: exit 4, outcome aborted, message recorded", async (t) => {
	const host = await createSocketHost(t, async (request) => {
		if (request.method === "agent/initialize") return { result: { protocolVersion: 2, tools: [], toolTimeoutSeconds: 1800 } };
		return { error: { code: -32002, message: "learner stopped the run" } };
	});
	const run = runFakeVibe(t, {
		agentSocket: host.sockPath,
		scenario: [
			JSON.stringify({ fake: "user-echo" }),
			JSON.stringify({ fake: "call-tool", name: "lh.ask_user_question", input: { question: "held" } }),
			JSON.stringify({ fake: "reply" }),
		],
	});
	assert.deepEqual(await run.exit, { code: 4, signal: null });

	const exported = JSON.parse(readFileSync(run.exportPath, "utf8"));
	assert.equal(exported.outcome, "aborted");
	assert.equal(exported.stop_reason, "interrupted");
	assert.deepEqual(exported.error, { message: "learner stopped the run", code: null });
	assert.equal(typeof exported.session_id, "string");
	// Spike run3 shape: the abort export still carries usage.
	assert.equal(typeof exported.usage.total_tokens, "number");
});

test("--session-id state persists; --resume continues it and rejects a model switch", async (t) => {
	const stateDir = mkdtempSync(join(tmpdir(), "lh-vibe-state-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const sessionId = randomUUID();
	const scenario = (answer: string) => [JSON.stringify({ fake: "user-echo" }), JSON.stringify({ fake: "reply", text: answer })];

	const first = runFakeVibe(t, {
		prompt: "first turn input", sessionId,
		env: { FAKE_VIBE_STATE_DIR: stateDir },
		scenario: scenario("first answer"),
	});
	assert.deepEqual(await first.exit, { code: 0, signal: null });
	const stateOne = JSON.parse(readFileSync(join(stateDir, `${sessionId}.json`), "utf8"));
	assert.deepEqual(stateOne.turns.map((turn: { prompt: string }) => turn.prompt), ["first turn input"]);

	const second = runFakeVibe(t, {
		prompt: "second turn input", resume: sessionId,
		env: { FAKE_VIBE_STATE_DIR: stateDir },
		captures: ["prompt"],
		scenario: scenario("second answer"),
	});
	assert.deepEqual(await second.exit, { code: 0, signal: null });
	assert.equal(readFileSync(second.capture.prompt!, "utf8"), "second turn input");
	const stateTwo = JSON.parse(readFileSync(join(stateDir, `${sessionId}.json`), "utf8"));
	assert.deepEqual(stateTwo.turns.map((turn: { prompt: string }) => turn.prompt), ["first turn input", "second turn input"]);
	assert.equal(JSON.parse(readFileSync(second.exportPath, "utf8")).session_id, sessionId);

	const switched = runFakeVibe(t, { prompt: "try a model switch", resume: sessionId, model: "zai-glm-5-3" });
	assert.deepEqual(await switched.exit, { code: 1, signal: null });
	assert.deepEqual(JSON.parse(readFileSync(switched.exportPath, "utf8")), {
		outcome: "usage_error", stop_reason: null, error: { message: "--model only applies to a new session", code: null },
		session_id: null, usage: null, cost_usd: null, steps: null,
	});

	const unknown = runFakeVibe(t, { prompt: "resume a ghost", resume: randomUUID() });
	assert.deepEqual(await unknown.exit, { code: 1, signal: null });
	assert.match(JSON.parse(readFileSync(unknown.exportPath, "utf8")).error.message, /no session .* to resume/);

	const conflicting = runFakeVibe(t, { prompt: "both flags", sessionId: randomUUID(), resume: sessionId });
	assert.deepEqual(await conflicting.exit, { code: 1, signal: null });
	assert.match(JSON.parse(readFileSync(conflicting.exportPath, "utf8")).error.message, /--session-id cannot be combined with --resume/);

	const workdir = runFakeVibe(t, { prompt: "workdir plus socket", agentSocket: "/tmp/opencode/never-listening.sock", extraArgs: ["--workdir", "/tmp"] });
	assert.deepEqual(await workdir.exit, { code: 1, signal: null });
	assert.match(JSON.parse(readFileSync(workdir.exportPath, "utf8")).error.message, /--workdir cannot be combined with --agent-socket/);
});

test("containment violations fail loudly without writing an export", async (t) => {
	const missing = runFakeVibe(t, { env: { VIBE_ENABLE_TELEMETRY: undefined } });
	assert.deepEqual(await missing.exit, { code: 2, signal: null });
	assert.match(missing.stderrText(), /containment violation: VIBE_ENABLE_TELEMETRY must be 0/);
	assert.equal(existsSync(missing.exportPath), false);

	const leaked = runFakeVibe(t, { env: { MISTRAL_API_KEY: "sk-must-not-leak" } });
	assert.deepEqual(await leaked.exit, { code: 2, signal: null });
	assert.match(leaked.stderrText(), /MISTRAL_API_KEY must not reach the CLI/);
	assert.equal(existsSync(leaked.exportPath), false);
});

test("env-knob outcomes carry the D5 exit codes and export outcomes", async (t) => {	const cases: Array<{ outcome: string; code: number; stopReason: string | null }> = [
		{ outcome: "refusal", code: 3, stopReason: null },
		{ outcome: "length", code: 3, stopReason: null },
		{ outcome: "aborted", code: 4, stopReason: "interrupted" },
		{ outcome: "infrastructure_failure", code: 2, stopReason: null },
	];
	for (const expected of cases) {
		const run = runFakeVibe(t, { env: { FAKE_VIBE_OUTCOME: expected.outcome } });
		assert.deepEqual(await run.exit, { code: expected.code, signal: null }, expected.outcome);

		const exported = JSON.parse(readFileSync(run.exportPath, "utf8"));
		assert.equal(exported.outcome, expected.outcome);
		assert.equal(exported.stop_reason, expected.stopReason, expected.outcome);
		assert.equal(typeof exported.error.message, "string", expected.outcome);

		// The default script streamed before the outcome took effect.
		const assistant = run.stdoutText().trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.role === "assistant");
		assert.ok(assistant, expected.outcome);
		assert.deepEqual(assistant.content, [{ type: "text", text: "FAKE-VIBE-OK" }], expected.outcome);
	}
});

test("FAKE_VIBE_META writes the copied session journal the CLI leaves next to export.json (design D2/D4)", async (t) => {
	const run = runFakeVibe(t, { env: { FAKE_VIBE_META: JSON.stringify({ active_model: "mistral-large-4-0", input_tokens: 9_000, output_tokens: 349 }) } });
	assert.deepEqual(await run.exit, { code: 0, signal: null });
	const meta = JSON.parse(readFileSync(join(run.dir, "run-out", "session", "meta.json"), "utf8")) as {
		session_id: string;
		config: { active_model: string; model_name: string };
		context_tokens: number;
		context_unmeasured?: boolean;
		context_usage: { input_tokens: number; output_tokens: number; total_tokens: number };
	};
	const exported = JSON.parse(readFileSync(run.exportPath, "utf8")) as { session_id: string };
	// The gauge is the CLI's own reading: input + output as it gauges it.
	assert.equal(meta.session_id, exported.session_id, "the journal belongs to the run's session");
	assert.equal(meta.context_usage.input_tokens, 9_000);
	assert.equal(meta.context_usage.output_tokens, 349);
	assert.equal(meta.context_usage.total_tokens, 9_349);
	assert.equal(meta.context_tokens, 9_349);
	assert.equal(meta.config.active_model, "mistral-large-4-0", "the model the session resolved");
	assert.equal(meta.config.model_name, "mistral-large-4-0");
	assert.equal(meta.context_unmeasured, undefined, "a fresh gauge is not flagged stale");
});

test("FAKE_VIBE_CONTEXT_UNMEASURED flags the journal's gauge stale", async (t) => {
	const run = runFakeVibe(t, {
		env: {
			FAKE_VIBE_META: JSON.stringify({ active_model: "mistral-large-4-0", input_tokens: 9_000, output_tokens: 349 }),
			FAKE_VIBE_CONTEXT_UNMEASURED: "1",
		},
	});
	assert.deepEqual(await run.exit, { code: 0, signal: null });
	const meta = JSON.parse(readFileSync(join(run.dir, "run-out", "session", "meta.json"), "utf8")) as { context_unmeasured?: boolean };
	assert.equal(meta.context_unmeasured, true, "the gauge keeps its reading but is flagged stale");
});

test("without FAKE_VIBE_META the journal is absent (the older-CLI / killed-process fallback case)", async (t) => {
	const run = runFakeVibe(t, {});
	assert.deepEqual(await run.exit, { code: 0, signal: null });
	assert.equal(existsSync(join(run.dir, "run-out", "session", "meta.json")), false);
	assert.equal(existsSync(run.exportPath), true, "the export is still written");
	assert.equal(existsSync(join(run.dir, "run-out", "session")), false);
});
