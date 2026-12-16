/**
 * Stand-in for the vibe CLI in tests (idiom of fake-claude.mjs): one spawn is
 * one one-shot `vibe -p` run. It parses the design-D2 invocation, replays the
 * scenario file named by FAKE_VIBE_SCENARIO, plays the agent-socket CLIENT
 * role against --agent-socket (one compact JSON-RPC 2.0 line per connection,
 * like the real CLI), keeps --session-id state across spawns, and writes
 * --output-dir/export.json on every exit path the real CLI writes.
 *
 * Scenario lines that are not directives stream to stdout verbatim as
 * --output streaming NDJSON. Directives (a "fake" key):
 *   {"fake":"user-echo"}                                   stream the user-echo entry for the -p prompt
 *   {"fake":"call-tool","name":"lh.echo","input":{...}}    one agent-socket tools/call; blocks for the reply (a slow host holds the run); output recorded for "reply"
 *   {"fake":"reply","text":"..."}                          stream one assistant message; text defaults to recorded outputs joined by " | "
 *   {"fake":"hold"}                                        stay alive until killed (like the CLI waiting on a held call)
 *   {"fake":"exit","code":1,"stderr":"..."}                write stderr and exit raw (no export)
 *   {"fake":"checkpoint"}                                  notify the parent after earlier sends finish
 *   {"fake":"wait-for-message"}                            pause until the test releases the child over IPC
 *   {"fake":"ignore-term"}                                 ignore SIGTERM to exercise kill escalation
 *
 * Env knobs:
 *   FAKE_VIBE_VERSION        --version output (default "vibe 3.2.3")
 *   FAKE_VIBE_SCENARIO       scenario file; without it the run is user-echo + reply "FAKE-VIBE-OK"
 *   FAKE_VIBE_OUTCOME        export outcome override: finished | refusal | length | deadline | terminated | aborted | turn_limit | token_limit | price_limit | usage_error | config_error | infrastructure_failure (exit codes per design D5)
 *   FAKE_VIBE_USAGE          export usage override as JSON
 *   FAKE_VIBE_EXPORT_CONFIG  export config override as JSON (the redacted resolved config the real CLI carries; design D3's verification reads it)
 *   FAKE_VIBE_META           copied session journal: JSON {active_model, input_tokens, output_tokens} — writes --output-dir/session/meta.json with the CLI's context gauge (input + output as the CLI gauges it) and the resolved model (design D2/D4)
 *   FAKE_VIBE_CONTEXT_UNMEASURED  set to "1" to flag the journal's gauge as stale (context_unmeasured, design D2)
 *   FAKE_VIBE_ABORT_MESSAGE message for the aborted outcome knob
 *   FAKE_VIBE_ERROR_MESSAGE  message for the usage_error / config_error / infrastructure_failure knobs
 *   FAKE_VIBE_HOLD_MARKER    written when the run starts holding (a test seam for mid-run aborts)
 *   FAKE_VIBE_STATE_DIR      where --session-id state persists (defaults to VIBE_SESSION_LOGGING__SAVE_DIR)
 *   FAKE_VIBE_PROMPT         when set, receives the -p prompt text
 *   FAKE_VIBE_SYSTEM_PROMPT  when set, receives the --system-prompt-file contents (for hash assertions)
 *   FAKE_VIBE_INVOCATION     when set, receives JSON {argv, flags, env, cwd} for launch assertions
 *
 * Spike-verified export shapes: finished / aborted (-32002 reply) /
 * usage_error from --model with --resume. The env-knob outcomes refusal,
 * length, deadline and plain aborted were not exercised by the spike; their
 * shapes here are the fixture's stand-in contract — the stream module maps
 * by (exit code, outcome) per design D5. Containment violations (missing
 * journal redirect, telemetry on, a leaked MISTRAL_API_KEY) are fixture
 * tripwires for harness bugs: stderr + exit 2, no export.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { on } from "node:events";
import * as net from "node:net";
import { join } from "node:path";

const HOLD_INTERVAL_MS = 60_000;
const parentMessages = on(process, "message");

const args = process.argv.slice(2);
const flag = (name) => {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
};
const has = (name) => args.includes(name);

/** Usage errors predate the run, so their export carries the spike's run4c
 * shape: null session/usage/cost/steps. */
function usageError(message, outputDir) {
	if (outputDir) {
		mkdirSync(outputDir, { recursive: true });
		writeFileSync(join(outputDir, "export.json"), JSON.stringify({
			outcome: "usage_error", stop_reason: null, error: { message, code: null },
			session_id: null, usage: null, cost_usd: null, steps: null,
		}));
	}
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

if (has("--version")) {
	process.stdout.write(`${process.env.FAKE_VIBE_VERSION ?? "vibe 3.2.3"}\n`);
	process.exit(0);
}

const promptText = flag("-p") ?? flag("--prompt");
const outputMode = flag("--output");
const outputDir = flag("--output-dir");
const sessionIdArg = flag("--session-id");
const resumeId = flag("--resume");
const model = flag("--model");
const thinking = flag("--thinking");
const timeLimit = flag("--time-limit");
const approvalPolicy = flag("--approval-policy");
const agentSocket = flag("--agent-socket");
const systemPromptFile = flag("--system-prompt-file");

if (promptText === undefined) usageError("-p is required for a one-shot run", outputDir);
if (outputMode !== "streaming") usageError("fake-vibe supports only --output streaming", outputDir);
// Verified live 2026-12-14: the CLI rejects --model on a resumed session (exit 1).
if (resumeId !== undefined && model !== undefined) usageError("--model only applies to a new session", outputDir);
// Verified live 2026-12-14 (owner bug report): the CLI rejects --thinking on a
// resumed session the same way — thinking is a session-creation property.
if (resumeId !== undefined && thinking !== undefined) usageError("--thinking only applies to a new session", outputDir);
if (resumeId !== undefined && sessionIdArg !== undefined) usageError("--session-id cannot be combined with --resume", outputDir);
if (has("--workdir") && agentSocket !== undefined) usageError("--workdir cannot be combined with --agent-socket", outputDir);

// Containment tripwires: every harness spawn must redirect session journals,
// silence telemetry/update checks, and never leak a Mistral BYOK key.
const violations = [];
if (!process.env.VIBE_SESSION_LOGGING__SAVE_DIR) violations.push("VIBE_SESSION_LOGGING__SAVE_DIR is unset");
if (process.env.VIBE_SESSION_LOGGING__SESSION_PREFIX !== "learnharness") violations.push("VIBE_SESSION_LOGGING__SESSION_PREFIX must be learnharness");
if (process.env.VIBE_ENABLE_TELEMETRY !== "0") violations.push("VIBE_ENABLE_TELEMETRY must be 0");
if (process.env.VIBE_ENABLE_UPDATE_CHECKS !== "0") violations.push("VIBE_ENABLE_UPDATE_CHECKS must be 0");
if (process.env.MISTRAL_API_KEY !== undefined) violations.push("MISTRAL_API_KEY must not reach the CLI");
if (violations.length > 0) {
	process.stderr.write(`fake-vibe: containment violation: ${violations.join("; ")}\n`);
	process.exit(2);
}

const version = (process.env.FAKE_VIBE_VERSION ?? "vibe 3.2.3").replace(/^vibe /, "");
const stateDir = process.env.FAKE_VIBE_STATE_DIR ?? process.env.VIBE_SESSION_LOGGING__SAVE_DIR;
const sessionUuid = resumeId ?? sessionIdArg ?? randomUUID();
const stateFile = stateDir ? join(stateDir, `${sessionUuid}.json`) : null;
const systemPromptHash = systemPromptFile !== undefined
	? createHash("sha256").update(readFileSync(systemPromptFile)).digest("hex")
	: null;

function readState() {
	if (stateFile === null) return null;
	try {
		return JSON.parse(readFileSync(stateFile, "utf8"));
	} catch {
		return null;
	}
}

// --resume asserts continuity: the prior session must exist with turns.
const priorState = resumeId !== undefined ? readState() : null;
if (resumeId !== undefined && (!priorState || priorState.turns.length === 0)) {
	usageError(`no session ${resumeId} to resume`, outputDir);
}

if (stateFile !== null) {
	const turns = priorState ? [...priorState.turns] : [];
	turns.push({ prompt: promptText, model, thinking, systemPromptHash, at: new Date().toISOString() });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(stateFile, JSON.stringify({ sessionId: sessionUuid, turns }));
}

if (process.env.FAKE_VIBE_PROMPT !== undefined) writeFileSync(process.env.FAKE_VIBE_PROMPT, promptText);
if (process.env.FAKE_VIBE_SYSTEM_PROMPT !== undefined && systemPromptFile !== undefined) {
	writeFileSync(process.env.FAKE_VIBE_SYSTEM_PROMPT, readFileSync(systemPromptFile, "utf8"));
}
if (process.env.FAKE_VIBE_INVOCATION !== undefined) {
	writeFileSync(process.env.FAKE_VIBE_INVOCATION, JSON.stringify({
		argv: args,
		cwd: process.cwd(),
		prompt: promptText,
		flags: {
			outputMode, outputDir, sessionId: sessionIdArg ?? null, resume: resumeId ?? null,
			model, thinking, timeLimit, approvalPolicy,
			agentSocket: agentSocket ?? null, systemPromptFile: systemPromptFile ?? null,
		},
		systemPromptHash,
		env: {
			saveDir: process.env.VIBE_SESSION_LOGGING__SAVE_DIR,
			prefix: process.env.VIBE_SESSION_LOGGING__SESSION_PREFIX,
			telemetry: process.env.VIBE_ENABLE_TELEMETRY,
			updateChecks: process.env.VIBE_ENABLE_UPDATE_CHECKS,
			autoApprove: process.env.VIBE_ENABLE_AUTO_APPROVE,
		},
	}));
}

// Streaming NDJSON entries carry the spike's journal-entry shape.
const turnHash = randomUUID().replaceAll("-", "");
const turnId = `turn-${turnHash}`;
const userEntryId = `user-turn-${turnHash}-1`;
function baseEntry(overrides) {
	const at = Date.now();
	return {
		sessionId: sessionUuid, turnId, inputEntryId: userEntryId,
		createdAt: at, updatedAt: at, generationStatus: "completed", relatedEntryId: null,
		...overrides,
	};
}
function writeLine(line) {
	return new Promise((resolve) => process.stdout.write(`${line}\n`, resolve));
}
function emitUserEcho() {
	return writeLine(JSON.stringify(baseEntry({
		id: userEntryId, inputEntryId: null, type: "message", role: "user",
		content: [{ type: "text", text: promptText }], source: "turn_start", userDisplayContent: null, outcome: null,
	})));
}
function emitAssistant(text) {
	return writeLine(JSON.stringify(baseEntry({
		id: `assistant-${randomUUID()}`, type: "message", role: "assistant",
		content: [{ type: "text", text }], source: "harness", userDisplayContent: null, outcome: { type: "committed" },
	})));
}

/** The real CLI opens one connection per JSON-RPC request: write one compact
 * line, read one line, close. A host that never answers holds the run. */
let nextRpcId = 1;
function rpc(method, params) {
	return new Promise((resolve, reject) => {
		const id = nextRpcId++;
		const socket = net.connect(agentSocket);
		const fail = (error) => {
			socket.destroy();
			reject(error);
		};
		socket.on("error", fail);
		let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			const line = buffer.slice(0, newline).trim();
			socket.end();
			try {
				const reply = JSON.parse(line);
				if (reply.id !== id) throw new Error(`rpc id mismatch: sent ${id}, got ${reply.id}`);
				resolve(reply);
			} catch (error) {
				fail(error);
			}
		});
		socket.on("connect", () => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
	});
}

/** A -32002 error reply stops the run: exit 4, outcome aborted (design D3). */
class AbortRun extends Error {}

async function initialize() {
	const reply = await rpc("agent/initialize", { protocolVersion: 2, vibeVersion: version });
	if (reply.error) {
		if (reply.error.code === -32002) throw new AbortRun(reply.error.message);
		throw new Error(`handshake rejected: ${reply.error.message}`);
	}
	if (reply.result?.protocolVersion !== 2) throw new Error("host did not echo protocolVersion 2");
	return reply.result;
}

async function callTool(name, input) {
	const reply = await rpc("tools/call", {
		callbackId: randomUUID(),
		name,
		input,
		toolCallId: `chatcmpl-tool-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
		caller: { sessionId: sessionUuid, rootSessionId: sessionUuid, parentSessionId: sessionUuid },
	});
	if (reply.error) {
		if (reply.error.code === -32002) throw new AbortRun(reply.error.message);
		return { error: reply.error.message };
	}
	const { output, error } = reply.result ?? {};
	// A result error is a tool error the model reads; the run continues.
	return error !== undefined ? { error: error.message } : { output };
}

const usage = process.env.FAKE_VIBE_USAGE ? JSON.parse(process.env.FAKE_VIBE_USAGE) : { input_tokens: 12, output_tokens: 34, cached_input_tokens: 0, total_tokens: 46 };
const OUTCOME_EXIT_CODES = { finished: 0, refusal: 3, length: 3, deadline: 3, terminated: 3, aborted: 4, usage_error: 1, config_error: 1, infrastructure_failure: 2, turn_limit: 3, token_limit: 3, price_limit: 3 };
const OUTCOME_MESSAGES = {
	refusal: "The model declined to answer",
	length: "Run hit the output token limit",
	deadline: "Run exceeded its time limit",
	aborted: process.env.FAKE_VIBE_ABORT_MESSAGE ?? "Run aborted",
	usage_error: process.env.FAKE_VIBE_ERROR_MESSAGE ?? "usage error",
	config_error: process.env.FAKE_VIBE_ERROR_MESSAGE ?? "config error",
	infrastructure_failure: process.env.FAKE_VIBE_ERROR_MESSAGE ?? "infrastructure failure",
};

let steps = 0;
let settled = false;
/** The copied session journal (design D2/D4): the real CLI copies its
 * session/ directory next to export.json on every settled exit; the
 * spike-verified meta.json shape carries the CLI's own context gauge
 * (`context_usage`, summed as input + output), the staleness flag
 * (`context_unmeasured`), and the resolved model (`config.active_model` —
 * the export's own config field stays empty). Without FAKE_VIBE_META the
 * journal is absent: the older-CLI / killed-process fallback case. */
function writeJournalMeta() {
	const meta = process.env.FAKE_VIBE_META;
	if (!meta || !outputDir) return;
	let parsed;
	try {
		parsed = JSON.parse(meta);
	} catch {
		return; // a bad knob leaves the journal absent: the fallback case
	}
	const input = parsed.input_tokens ?? 0;
	const output = parsed.output_tokens ?? 0;
	mkdirSync(join(outputDir, "session"), { recursive: true });
	writeFileSync(join(outputDir, "session", "meta.json"), JSON.stringify({
		session_id: sessionUuid,
		parent_session_id: null,
		config: { active_model: parsed.active_model ?? "", model_name: parsed.active_model ?? "" },
		runtime_path: "session_api",
		context_tokens: input + output,
		context_tokens_position: 2,
		context_unmeasured: process.env.FAKE_VIBE_CONTEXT_UNMEASURED === "1" ? true : undefined,
		token_usage: { ...usage, total_tokens: usage.input_tokens + usage.output_tokens },
		context_usage: {
			input_tokens: input,
			output_tokens: output,
			total_tokens: input + output,
			cached_input_tokens: 0,
		},
		environment: { working_directory: process.cwd() },
	}));
}

function settle({ outcome, stopReason = null, error = null, exitCode }) {
	if (settled) return;
	settled = true;
	if (outputDir) {
		mkdirSync(outputDir, { recursive: true });
		const exportConfig = process.env.FAKE_VIBE_EXPORT_CONFIG;
		let config;
		if (exportConfig !== undefined) {
			try {
				config = JSON.parse(exportConfig);
			} catch {
				config = undefined; // a bad knob leaves the config field absent
			}
		}
		writeFileSync(join(outputDir, "export.json"), JSON.stringify({
			outcome, stop_reason: stopReason, error,
			session_id: sessionUuid, usage, cost_usd: 0.0, steps,
			...(config !== undefined ? { config } : {}),
		}));
		writeJournalMeta();
	}
	process.exit(exitCode);
}

// SIGTERM stops the run resumably: outcome terminated, exit 3 (spike-verified).
let ignoringTerm = false;
process.on("SIGTERM", () => {
	if (!ignoringTerm) settle({ outcome: "terminated", exitCode: 3 });
});

const collected = [];
function formatToolResult(result) {
	if (result.error !== undefined) return `ERROR: ${result.error}`;
	return typeof result.output === "string" ? result.output : JSON.stringify(result.output);
}

const lines = process.env.FAKE_VIBE_SCENARIO !== undefined
	? readFileSync(process.env.FAKE_VIBE_SCENARIO, "utf8").split("\n").filter(Boolean)
	: [JSON.stringify({ fake: "user-echo" }), JSON.stringify({ fake: "reply", text: "FAKE-VIBE-OK" })];

let held = false;
try {
	if (agentSocket !== undefined) await initialize();
	for (const line of lines) {
		const directive = JSON.parse(line);

		if (directive.fake === "user-echo") {
			await emitUserEcho();
			continue;
		}
		if (directive.fake === "call-tool") {
			if (agentSocket === undefined) throw new Error(`scenario requested ${directive.name} but no --agent-socket was given`);
			steps += 1;
			collected.push(await callTool(directive.name, directive.input));
			continue;
		}
		if (directive.fake === "reply") {
			steps += 1;
			await emitAssistant(directive.text ?? collected.map(formatToolResult).join(" | "));
			continue;
		}
		if (directive.fake === "hold") {
			held = true;
			// Stay alive until killed even with no pending call (the real CLI
			// holds between turns); the interval keeps the loop from emptying.
			setInterval(() => {}, 10_000);
			// Test seam: a deterministic "the child is up and holding" marker,
			// written after the SIGTERM handler is registered (line below).
			if (process.env.FAKE_VIBE_HOLD_MARKER) writeFileSync(process.env.FAKE_VIBE_HOLD_MARKER, `${process.pid}\n`);
			break;
		}
		if (directive.fake === "exit") {
			process.stderr.write(directive.stderr ?? "");
			process.exit(directive.code);
		}
		if (directive.fake === "ignore-term") {
			ignoringTerm = true;
			continue;
		}
		if (directive.fake === "checkpoint") {
			process.send?.({ fake: "checkpoint" });
			continue;
		}
		if (directive.fake === "wait-for-message") {
			await parentMessages.next();
			continue;
		}

		await writeLine(line);
	}
	if (!held) {
		const outcome = process.env.FAKE_VIBE_OUTCOME ?? "finished";
		settle({
			outcome,
			stopReason: outcome === "aborted" ? "interrupted" : null,
			error: OUTCOME_MESSAGES[outcome] !== undefined ? { message: OUTCOME_MESSAGES[outcome], code: null } : null,
			exitCode: OUTCOME_EXIT_CODES[outcome] ?? 0,
		});
	}
} catch (error) {
	if (error instanceof AbortRun) {
		settle({ outcome: "aborted", stopReason: "interrupted", error: { message: error.message, code: null }, exitCode: 4 });
	} else {
		process.stderr.write(`fake-vibe: ${String(error)}\n`);
		settle({ outcome: "infrastructure_failure", error: { message: String(error), code: null }, exitCode: 2 });
	}
}
