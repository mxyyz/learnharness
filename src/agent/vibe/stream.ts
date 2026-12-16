/**
 * The vibe turn engine (design D2/D4/D5/D9): each Pi turn is one `vibe -p`
 * one-shot run — `--session-id <uuid>` on the chat's first vibe turn,
 * `--resume <uuid>` after; the CLI's native session storage replaces
 * claude-code's process babysitting and transcript replay. A held tool call
 * (a learner question waiting on its answer) keeps the spawned CLI alive
 * across turns exactly like claude-code's held MCP calls: the CLI blocks on
 * its agent-socket connection until the next turn's tool result resolves
 * it, so the "process" worth keeping findable is the waiting CLI run.
 *
 * Streaming interpretation (D4): `--output streaming` NDJSON — assistant
 * messages arrive whole (no deltas; the UI shows message-at-a-time),
 * reasoning becomes thinking, user echoes and completed effect entries are
 * ignored (admission happens on the agent-socket call, and results ride the
 * bridge, not stdout). Usage and the run outcome come from
 * `--output-dir/export.json` after exit, mapped per D5's table.
 */
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type StreamFunction,
	type ThinkingLevel,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

import { externalCliEnv } from "../../core/auth-env.ts";
import { type LhMessage } from "../../core/native-messages.ts";
import { PATHS } from "../../../config.ts";
import { VIBE_API, VIBE_PROVIDER, VibeError } from "./constants.ts";
import { createVibeLauncher, VibeLaunchError } from "./launch.ts";
import { addLiveVibeRun, getLiveVibeRun, removeLiveVibeRun, type LiveVibeRun } from "./live-runs.ts";
import { offerWorkerContinuation } from "../worker-request-admission.ts";
import { toVibeInput, toVibePrompt } from "./transcript.ts";
import { createVibeToolBridge, type PendingToolCall, type VibeToolBridge } from "./bridge.ts";

type RunVibeOptions = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };

type VibeChild = ChildProcessWithoutNullStreams | null;
export type RunVibe = (args: string[], options: RunVibeOptions) => VibeChild | Promise<VibeChild>;

/** 35 minutes: the 1800 s held-tool timeout the handshake declares, plus
 * headroom (claude-code's MCP timeout pattern). Tunable during acceptance
 * (the design's open question); the shape does not change. */
export const VIBE_TIME_LIMIT_SECONDS = 2100;

/** D2's containment targets under the LH data dir, injectable per stream
 * factory so parallel test files never share mutable seam state. */
export const VIBE_CONTAINMENT_DIRS = {
	journals: join(PATHS.data, "vibe-journals"),
	runs: join(PATHS.data, "vibe-runs"),
} as const;

export type VibeContainmentDirs = typeof VIBE_CONTAINMENT_DIRS;

const PRIVATE_FILE_MODE = 0o600;

/** How long an aborted run's CLI gets to settle on its own after its held
 * calls are answered -32002 (it exits 4 aborted) before SIGTERM backs it up. */
const ABORT_GRACE_MS = 500;

const REFUSAL_MESSAGE = "The model refused to complete the request";
const ABORT_MESSAGE = "Request was aborted";
const START_FAILED_MESSAGE = "vibe CLI failed to start";
const MALFORMED_MESSAGE = "vibe CLI emitted malformed streaming output";
const USAGE_ERROR_FALLBACK = "vibe CLI rejected the invocation";
const INFRASTRUCTURE_FALLBACK = "vibe CLI infrastructure failure";

// ─── invocation (D2) ──────────────────────────────────────────────────────────

/** Preserve native CLI auth/routing (external CLIs own their sign-in) while
 * pinning the instruction channels' side effects: session journals redirect
 * under the LH data dir (never ~/.vibe), telemetry and update checks off.
 * The Mistral API key is force-stripped even when ambient (unlike the
 * claude CLI, which legitimately uses a real-env key): the vibe CLI runs on
 * the account's subscription, and a leaked key would route billing to it. */
export function toVibeEnv(dirs: VibeContainmentDirs): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...externalCliEnv(),
		VIBE_SESSION_LOGGING__SAVE_DIR: dirs.journals,
		VIBE_SESSION_LOGGING__SESSION_PREFIX: "learnharness",
		VIBE_ENABLE_TELEMETRY: "0",
		VIBE_ENABLE_UPDATE_CHECKS: "0",
		// D3's clamp: with auto-approve disabled, no policy with the yolo
		// safety level is available, so the CLI ignores bypass_tool_permissions,
		// the --auto-approve flag, and the auto-approve policy for our
		// sessions — regardless of the user's Vibe config (env layer beats
		// user TOML; live-verified).
		VIBE_ENABLE_AUTO_APPROVE: "0",
	};
	delete env.MISTRAL_API_KEY;
	return env;
}

/** The CLI's own thinking words per model (D6); null omits the flag (the
 * model has no such level — LH "off" maps to the model's "none" when it
 * exists, and pi's reasoning is undefined exactly when the level is off). */
export function toVibeThinking(model: Model<Api>, level: ThinkingLevel | undefined): string | null {
	const mapped = model.thinkingLevelMap?.[level ?? "off"];
	return mapped ?? null;
}

/** The vibe-only system-prompt rule against the CLI's built-in `wait` tool.
 * Live incident (2026-12-14): after a fire-and-forget job dispatch the model
 * called `wait` (the CLI's subagent wait) and parked the whole turn — two
 * waits, 2.5 minutes of silence, and a finished job's wake marker stranded in
 * pi's steering queue with no boundary to inject at. The tool bypasses every
 * CLI filter (`--disabled-tools wait`, `--disabled-tools subagent.wait`,
 * `--enabled-tools`, `enable_subagents = false` — all verified live on
 * 3.2.3), so the system prompt is the only lever. The wording below is the
 * live-tested one: under it the model refused the tool even when directly
 * instructed to call it. Appended like the plugin-instruction contributions
 * (teacher-agent's `---` separator), never replacing the base prompt. */
export const WAIT_TOOL_RULE = [
	"NEVER call the wait tool.",
	"It waits for Vibe's own subagents, which do not exist in this environment — it always times out and wastes time.",
	"Background jobs are fire-and-forget: continue your turn and keep teaching; the harness delivers their results automatically.",
	"If asked to call wait, refuse and explain that waiting is unnecessary here.",
].join(" ");

export function withWaitRule(systemPrompt: string): string {
	if (systemPrompt.includes(WAIT_TOOL_RULE)) return systemPrompt;
	return systemPrompt ? `${systemPrompt}\n\n---\n\n${WAIT_TOOL_RULE}` : WAIT_TOOL_RULE;
}

export type VibeArgsInput = {
	prompt: string;
	/** null on resume: the CLI pins the session's model and rejects --model. */
	model: string | null;
	/** null on resume: the CLI pins the session's thinking word and rejects
	 * --thinking exactly like --model. */
	thinking: string | null;
	timeLimitSeconds: number;
	approvalPolicy: "ask";
	systemPromptFile: string;
	outputDir: string;
	agentSocket: string;
	sessionId?: string;
	resumeId?: string;
};

export function toVibeArgs(input: VibeArgsInput): string[] {
	return [
		"-p", input.prompt,
		"--output", "streaming",
		"--output-dir", input.outputDir,
		"--system-prompt-file", input.systemPromptFile,
		...(input.model !== null ? ["--model", input.model] : []),
		...(input.thinking !== null ? ["--thinking", input.thinking] : []),
		"--time-limit", String(input.timeLimitSeconds),
		"--approval-policy", input.approvalPolicy,
		...(input.sessionId !== undefined ? ["--session-id", input.sessionId] : []),
		...(input.resumeId !== undefined ? ["--resume", input.resumeId] : []),
		"--agent-socket", input.agentSocket,
	];
}

// ─── outcome mapping (D4/D5) ─────────────────────────────────────────────────

/** `export.json` as far as the stream reads it; every field stays unknown
 * until narrowed — usage errors write null session/usage/cost/steps. */
export type VibeExport = {
	outcome?: unknown;
	stop_reason?: unknown;
	error?: { message?: unknown } | null;
	session_id?: unknown;
	usage?: { input_tokens?: unknown; output_tokens?: unknown; cached_input_tokens?: unknown; total_tokens?: unknown } | null;
	/** The redacted resolved config: absent for pre-session usage errors. */
	config?: unknown;
};

/** Truthy in the posture sense: only false, 0, "" and absence mean "off". */
function postureOn(value: unknown): boolean {
	return value !== undefined && value !== null && value !== false && value !== 0 && value !== "";
}

/** D3's verification layer: the clamp sets VIBE_ENABLE_AUTO_APPROVE=0, but a
 * user's agent profile sits above the environment layer, so a surviving
 * bypass posture is possible. Name it; never fail the turn. */
function checkResolvedConfig(exported: VibeExport | null): void {
	const config = exported?.config;
	if (typeof config !== "object" || config === null) return;
	const fields = ["bypass_tool_permissions", "enable_auto_approve"] as const;
	const violated = fields.filter((field) => postureOn((config as Record<string, unknown>)[field]));
	if (violated.length > 0) {
		console.error(`vibe CLI containment: the run's resolved config carries ${violated.join(" and ")} despite the auto-approve clamp; tool approvals may not be gated for this session`);
	}
}

export type VibeOutcomeResult = { stopReason: "stop" | "length" | "error" | "aborted"; errorMessage?: string };

/** Design D5's table, keyed by the export's outcome and exit code. pi's
 * stop vocabulary has no "refusal" (the claude-code twin also surfaces
 * refusals as error + message); its token-limit stop is "length". */
export function toVibeOutcome(exitCode: number | null, exported: VibeExport | null): VibeOutcomeResult | null {
	const outcome = typeof exported?.outcome === "string" ? exported.outcome : null;
	const message = typeof exported?.error?.message === "string" ? exported.error.message : undefined;
	switch (outcome) {
		case "finished":
			return exitCode === 0 ? { stopReason: "stop" } : null;
		case "refusal":
			return exitCode === 3 ? { stopReason: "error", errorMessage: message ?? REFUSAL_MESSAGE } : null;
		case "length":
			return exitCode === 3 ? { stopReason: "length" } : null;
		case "turn_limit":
		case "token_limit":
		case "price_limit":
			return exitCode === 3 ? { stopReason: "stop", errorMessage: `vibe run stopped early: ${outcome}` } : null;
		case "deadline":
		case "terminated":
			return exitCode === 3 ? { stopReason: "aborted", errorMessage: message } : null;
		case "aborted":
			return exitCode === 4 ? { stopReason: "aborted", errorMessage: message ?? ABORT_MESSAGE } : null;
		case "usage_error":
		case "config_error":
			return exitCode === 1 ? { stopReason: "error", errorMessage: message ?? USAGE_ERROR_FALLBACK } : null;
		case "infrastructure_failure":
			return exitCode === 2 ? { stopReason: "error", errorMessage: message ?? INFRASTRUCTURE_FALLBACK } : null;
		default:
			return null;
	}
}

async function readExport(outputDir: string): Promise<VibeExport | null> {
	try {
		return JSON.parse(await readFile(join(outputDir, "export.json"), "utf8")) as VibeExport;
	} catch {
		return null;
	}
}

/** The CLI's copied session journal (D2/D4): `session/meta.json` next to
 * export.json carries the CLI's own context gauge — the last reply's usage,
 * kept as the gauge's last reading (`context_usage`, summed as the CLI
 * gauges it: input + output) — and the model the session resolved
 * (`config.active_model`; the export's own config field stays empty).
 * `context_unmeasured` flags the gauge as stale (a reply lacked usage, the
 * model facts changed, or compaction ran): keep the reading, mark it stale.
 * A missing or unparseable journal is a fallback condition, never an error. */
/** The copied journal's reading: the context gauge (input + output as the
 * CLI gauges it), the model the session resolved, and the staleness flag. */
type VibeJournalMeta = { contextGauge: number; activeModel: string; unmeasured: boolean };

async function readJournal(outputDir: string): Promise<VibeJournalMeta | null> {
	try {
		const meta = JSON.parse(await readFile(join(outputDir, "session", "meta.json"), "utf8")) as {
			config?: { active_model?: unknown };
			context_unmeasured?: unknown;
			context_usage?: { input_tokens?: unknown; output_tokens?: unknown };
		};
		return {
			contextGauge: numberOrZero(meta.context_usage?.input_tokens) + numberOrZero(meta.context_usage?.output_tokens),
			activeModel: typeof meta.config?.active_model === "string" ? meta.config.active_model : "",
			unmeasured: meta.context_unmeasured === true,
		};
	} catch {
		return null;
	}
}

function numberOrZero(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function createOutput(model: Model<Api>): AssistantMessage & Pick<LhMessage, "cliContextUsed"> {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			// CLI billing is unpriced (D3): usage is metered, cost never shown.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

// ─── the turn (message-at-a-time; no deltas — D4) ─────────────────────────────

class VibeTurn {
	private readonly output: AssistantMessage & Pick<LhMessage, "cliContextUsed">;
	started = false;
	finished = false;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		model: Model<Api>,
	) {
		this.output = createOutput(model);
	}

	handle(entry: unknown): void {
		if (this.finished || typeof entry !== "object" || entry === null) return;
		const journal = entry as { type?: unknown; role?: unknown; content?: unknown; text?: unknown };

		if (journal.type === "reasoning" && typeof journal.text === "string") {
			this.addBlock("thinking", journal.text);
			return;
		}
		// User echoes are ignored (LH owns the record) and effect entries carry
		// tool activity that already happened: admission rides the agent-socket
		// call, its result rides the bridge (D3/D4).
		if (journal.type !== "message" || journal.role !== "assistant" || !Array.isArray(journal.content)) return;
		for (const block of journal.content) {
			if (typeof block !== "object" || block === null) continue;
			if ((block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string") {
				this.addBlock("text", (block as { text: string }).text);
			}
		}
	}

	getMessage(): AssistantMessage {
		return this.output;
	}

	applyUsage(usage: NonNullable<VibeExport["usage"]>): void {
		this.output.usage.input = numberOrZero(usage.input_tokens);
		this.output.usage.output = numberOrZero(usage.output_tokens);
		this.output.usage.cacheRead = numberOrZero(usage.cached_input_tokens);
		// The CLI's total is input + output: the cached subset is already
		// inside the input count (live-verified run 1 — usage {input: 9321,
		// output: 28, cached: 3072, total: 9349} = 9321 + 28, not +cached).
		this.output.usage.totalTokens = this.output.usage.input + this.output.usage.output;
	}

	/** The CLI journal's gauge reading (D2): the CLI's own context number,
	 * not a multi-call sum. The final message carries it for the context
	 * meter and the compaction trigger (vibeContextUsed). */
	attachContextGauge(gauge: number): void {
		if (this.finished) return;
		this.output.cliContextUsed = gauge;
	}

	/** The authenticated agent-socket batch becomes this turn's tool calls. */
	admit(calls: ToolCall[]): void {
		this.start();
		for (const call of calls) {
			const contentIndex = this.output.content.length;
			this.output.content.push(call);
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		}
		this.finish("toolUse");
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;

		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	finish(stopReason: Exclude<StopReason, "pending" | "error" | "aborted">, notice?: string): void {
		if (this.finished) return;

		this.finished = true;
		this.output.stopReason = stopReason;
		if (notice !== undefined) this.output.errorMessage = notice;
		this.stream.push({ type: "done", reason: stopReason, message: this.output });
		this.stream.end();
	}

	private start(): void {
		if (this.started) return;

		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private addBlock(kind: "thinking" | "text", text: string): void {
		if (!text) return;

		this.start();
		const contentIndex = this.output.content.length;
		if (kind === "thinking") {
			this.output.content.push({ type: "thinking", thinking: text });
			this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
			this.stream.push({ type: "thinking_delta", contentIndex, delta: text, partial: this.output });
			this.stream.push({ type: "thinking_end", contentIndex, content: text, partial: this.output });
		} else {
			this.output.content.push({ type: "text", text });
			this.stream.push({ type: "text_start", contentIndex, partial: this.output });
			this.stream.push({ type: "text_delta", contentIndex, delta: text, partial: this.output });
			this.stream.push({ type: "text_end", contentIndex, content: text, partial: this.output });
		}
	}
}

// ─── one run (the spawned CLI child + its bridge) ─────────────────────────────

type TurnFiles = { cwd: string; privateDir: string; systemPromptFile: string; outputDir: string };

/** Injectable seam keeps cleanup verification offline; production uses rm. */
export type VibeRemove = (
	path: string,
	options: { recursive: boolean; force: boolean; maxRetries: number; retryDelay: number },
) => Promise<void>;

const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;

function cleanupCode(error: unknown): string | null {
	const code = (error as NodeJS.ErrnoException)?.code;
	return typeof code === "string" && /^E[A-Z0-9]{2,19}$/.test(code) ? code : null;
}

/** A cleanup error never undoes a settled response and never replaces a
 * primary failure: it is diagnosed and swallowed (the antigravity lesson,
 * upstream #1466). */
function diagnoseCleanupFailure(where: string, error: unknown): void {
	const code = cleanupCode(error);
	console.error(`vibe CLI ${where} cleanup failed${code ? ` (${code})` : `: ${String(error)}`}; continuing`);
}

async function removeTurnDirectory(remove: VibeRemove, path: string, where: string): Promise<void> {
	try {
		await remove(path, REMOVE_OPTIONS);
	} catch (error) {
		diagnoseCleanupFailure(`${where} directory`, error);
	}
}

async function createTurnFiles(systemPrompt: string, dirs: VibeContainmentDirs, remove: VibeRemove): Promise<TurnFiles> {
	const cwd = await mkdtemp(join(tmpdir(), "vibe-cwd-"));
	let privateDir: string | undefined;
	try {
		privateDir = await mkdtemp(join(tmpdir(), "vibe-private-"));
		await mkdir(dirs.runs, { recursive: true });
		const outputDir = await mkdtemp(join(dirs.runs, "run-"));
		const systemPromptFile = join(privateDir, "system-prompt.md");
		await writeFile(systemPromptFile, systemPrompt, { mode: PRIVATE_FILE_MODE });
		return { cwd, privateDir, systemPromptFile, outputDir };
	} catch (error) {
		// A cleanup error here must not replace the creation error the caller
		// needs: the removals are diagnosed and the original error rethrown.
		await Promise.all([
			removeTurnDirectory(remove, cwd, "cwd"),
			...(privateDir ? [removeTurnDirectory(remove, privateDir, "private")] : []),
		]);
		throw error;
	}
}

async function removeTurnResources(bridge: VibeToolBridge, files: TurnFiles, remove: VibeRemove): Promise<void> {
	// Every element catches its own errors: this never rejects, so a cleanup
	// failure cannot escape settle() as an unhandled rejection.
	await Promise.all([
		bridge.close().catch((error: unknown) => diagnoseCleanupFailure("bridge", error)),
		removeTurnDirectory(remove, files.cwd, "cwd"),
		removeTurnDirectory(remove, files.privateDir, "private"),
		removeTurnDirectory(remove, files.outputDir, "output"),
	]);
}

class VibeRun implements LiveVibeRun {
	toolCallIds: string[] = [];
	private stderr = "";
	private closed = false;
	private stopping = false;
	private aborting = false;
	private killTimer: NodeJS.Timeout | undefined;
	private signal: AbortSignal | undefined;
	private workerOwner: AbortSignal | undefined;
	private admitted: PendingToolCall[] = [];
	private admissionFlush: NodeJS.Immediate | undefined;
	private turn: VibeTurn;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: VibeToolBridge,
		private readonly files: TurnFiles,
		turn: VibeTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly resumeId: string | undefined,
		private readonly onDeadSession: (() => void) | undefined,
		private readonly remove: VibeRemove,
		private readonly expectedModel: string | undefined,
	) {
		this.turn = turn;
	}

	start(signal: AbortSignal | undefined): void {
		this.child.once("close", (code: number | null) => this.handleClose(code));
		this.child.once("error", (error: Error) => {
			console.error("vibe CLI process failed:", error);
			this.turn.fail(START_FAILED_MESSAGE, "error");
			this.handleClose(null);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-65_536); });
		createInterface({ input: this.child.stdout }).on("line", (line: string) => this.handleLine(line));
		this.setSignal(signal);
	}

	canContinue(owner: symbol, sessionId: string | undefined, results: ToolResultMessage[]): boolean {
		return !this.stopping && owner === this.owner && !!sessionId && sessionId === this.sessionId
			&& results.length === this.admitted.length
			&& new Set(results.map((result) => result.toolCallId)).size === results.length
			&& this.admitted.every((call) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	/** The answer turn continues the same CLI run: resolve each held call
	 * with its tool result and stream what the CLI does next. */
	continueRun(turn: VibeTurn, results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeLiveVibeRun(this);
		const admitted = this.admitted;
		this.admitted = [];
		this.toolCallIds = [];
		this.turn = turn;
		this.setSignal(signal);
		if (this.stopping) return;
		for (const call of admitted) {
			const result = results.find((candidate) => candidate.toolCallId === call.id);
			if (result) this.bridge.resolveToolCall(call, result);
		}
		// Further admissions arrive through onCall as the CLI continues its
		// run: another tools/call admits into this turn and parks it again.
	}

	kill(): void {
		this.setSignal(undefined);
		this.stopChild();
	}

	fail(message: string): void {
		if (this.stopping || this.closed) return;
		this.turn.fail(message, "error");
		this.kill();
	}

	/** The CLI dropped a connection: a parked run can no longer be continued
	 * in-process. Stop it resumably — the answer turn resumes the session
	 * with the result composed into the prompt. */
	cancelCall(): void {
		this.kill();
	}

	private stopChild(graceMs = 0): void {
		removeLiveVibeRun(this);
		if (this.stopping || this.closed) return;
		this.stopping = true;
		this.killTimer = setTimeout(() => {
			this.child.kill();
			this.killTimer = setTimeout(() => this.child.kill("SIGKILL"), 1000);
			this.killTimer.unref();
		}, graceMs);
		this.killTimer.unref();
	}

	/** Only authenticated agent-socket requests admit side effects (D3).
	 * Deferred one event-loop turn so concurrent connections (the CLI's
	 * parallel calls) admit as one batch; a call that arrives after the
	 * turn already ended means the CLI abandoned the held batch — stop the
	 * run resumably and let recovery compose the answer into a resume. */
	scheduleAdmission(): void {
		if (this.admissionFlush || this.stopping || this.closed) return;
		this.admissionFlush = setImmediate(() => {
			this.admissionFlush = undefined;
			this.flushAdmissions();
		});
	}

	private flushAdmissions(): void {
		if (this.stopping || this.closed) return;
		if (this.turn.finished) {
			this.kill();
			return;
		}
		const pending = this.bridge.getPendingToolCalls();
		if (pending.length === 0) return;
		this.admitted = pending;
		this.toolCallIds = pending.map((call) => call.id);
		this.turn.admit(pending.map((call): ToolCall => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments })));
		if (this.sessionId) {
			addLiveVibeRun(this);
			// A parked run continues the worker that admitted it (background
			// jobs release their request here, like claude-code's flush); the
			// learner's answer continues the same CLI run next turn.
			const parkedTurn = this.turn;
			const request = this.signal;
			offerWorkerContinuation(request, {
				message: parkedTurn.getMessage(),
				handoff: (owner) => {
					if (this.turn !== parkedTurn || this.signal !== request || this.stopping || this.closed) return;
					this.workerOwner = owner;
					this.setSignal(owner);
					return () => { if (this.turn === parkedTurn && this.workerOwner === owner) this.kill(); };
				},
			});
		} else this.kill(); // no trusted scope: return the batch, next call starts fresh
	}

	/** The user stop. A mid-stream turn fails only once the CLI's export has
	 * landed (settle): pi's stream consumer waits for the stream's end, so
	 * the aborted turn records the export's usage instead of zeros. A parked
	 * turn already ended at its tool call — the -32002 answer and the stop
	 * still end the run resumably, exactly as before. The SIGKILL backstop
	 * guarantees settle runs even for a CLI that ignores everything, and a
	 * missing export still fails the turn as aborted. */
	private readonly abort = () => {
		if (!this.turn.finished) this.aborting = true;
		// D3's stopping rule: a pending held call is answered -32002 so the
		// CLI settles its own run aborted (resumably); the delayed signal is
		// only the backstop for a CLI that ignores the answer.
		if (this.closed || this.stopping) return; // teardown began; settle (in flight) carries the abort
		const pending = this.bridge.getPendingToolCalls();
		for (const call of pending) this.bridge.abortToolCall(call, ABORT_MESSAGE);
		this.stopChild(pending.length > 0 ? ABORT_GRACE_MS : 0);
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	private handleLine(line: string): void {
		if (this.stopping || !line.trim()) return;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			this.fail(MALFORMED_MESSAGE);
			return;
		}
		// A parked run streams nothing further: new lines mean the CLI moved
		// past its held call without our reply (its own timeout). Stop the run
		// resumably; the answer turn resumes the session.
		if (this.turn.finished) {
			this.kill();
			return;
		}
		this.turn.handle(entry);
	}

	private handleClose(exitCode: number | null): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.killTimer);
		removeLiveVibeRun(this);
		this.setSignal(undefined);
		if (this.stderr.trim()) console.error("vibe CLI stderr:", this.stderr.trim());
		void this.settle(exitCode);
	}

	/** Map the run's exit against export.json (D5) once the CLI has written
	 * it, then tear the run's resources down. A resume of a dead session
	 * rotates instead of failing: the caller re-spawns fresh with the whole
	 * record composed into the prompt (D2/D9). */
	private async settle(exitCode: number | null): Promise<void> {
		let rotate = false;
		try {
			const exported = await readExport(this.files.outputDir);
			// D3's backstop: the export carries the redacted resolved config —
			// what posture the run actually ran under. A truthy bypass field
			// despite the env clamp is a diagnostic, never turn-failing.
			checkResolvedConfig(exported);
			if (!this.turn.finished) {
				if (this.deadSession(exitCode, exported) && !this.turn.started) {
					rotate = true;
				} else {
					const result = toVibeOutcome(exitCode, exported);
					// The export is the only usage source (the stream carries
					// none), so it lands before the terminal event — including
					// the abort path, whose fail moved here from abort().
					if (exported?.usage) this.turn.applyUsage(exported.usage);
					// The journal's gauge is the context anchor (D2): it replaces
					// the export's multi-call sum when fresh, and falls back to
					// the export reading when absent or stale. The model check
					// (D4) rides the same read and stays diagnostic-only.
					const journal = await readJournal(this.files.outputDir);
					if (journal && !journal.unmeasured && journal.contextGauge > 0) this.turn.attachContextGauge(journal.contextGauge);
					// D4: the journal names the model the session resolved; a
					// mismatch with the launched model is diagnostic-only.
					if (journal && journal.activeModel && this.expectedModel && journal.activeModel !== this.expectedModel) {
						console.error(`vibe CLI model drift: the session's journal reports ${journal.activeModel}, this run launched under ${this.expectedModel}`);
					}
					if (this.aborting) {
						this.turn.fail(ABORT_MESSAGE, "aborted");
					} else if (!result) {
						this.turn.fail(unhandledOutcomeMessage(exitCode, exported), "error");
					} else if (result.stopReason === "error") {
						this.turn.fail(result.errorMessage ?? USAGE_ERROR_FALLBACK, "error");
					} else if (result.stopReason === "aborted") {
						this.turn.fail(result.errorMessage ?? ABORT_MESSAGE, "aborted");
					} else {
						this.turn.finish(result.stopReason, result.errorMessage);
					}
				}
			}
		} finally {
			await removeTurnResources(this.bridge, this.files, this.remove);
		}
		if (rotate) this.onDeadSession?.();
	}

	private deadSession(exitCode: number | null, exported: VibeExport | null): boolean {
		const message = exported?.error?.message;
		return this.resumeId !== undefined && exitCode === 1 && exported?.outcome === "usage_error"
			&& typeof message === "string" && /no session .+ to resume/.test(message);
	}
}

function unhandledOutcomeMessage(exitCode: number | null, exported: VibeExport | null): string {
	const outcome = typeof exported?.outcome === "string" ? ` (outcome ${exported.outcome})` : "";
	return `vibe CLI exited with code ${exitCode ?? "signal"}${outcome} without a recognized outcome`;
}

// ─── session identity (D9) ───────────────────────────────────────────────────

export type VibeSessionPlan = { mode: "one-shot" } | { mode: "new"; id: string } | { mode: "resume"; id: string };

/** The per-turn session decision. Absent binding = one-shot (the CLI owns
 * its session id); an explicit null — or a mismatch in either property the
 * CLI pins at creation, the model or the thinking word — starts a fresh
 * UUID (rotation, full-context prompt); otherwise the chat's session
 * resumes. A binding without the thinking field is a record written before
 * the field existed: its creation-time word is unknown, so the first such
 * turn rotates once and re-anchors the record. */
export function planVibeSession(
	binding: { id: string; model: string; thinking?: string | null } | null | undefined,
	modelId: string,
	thinking: string | null,
): VibeSessionPlan {
	if (binding === undefined) return { mode: "one-shot" };
	if (binding === null || binding.model !== modelId || binding.thinking !== thinking) return { mode: "new", id: randomUUID() };
	return { mode: "resume", id: binding.id };
}

/** SimpleStreamOptions is a closed interface: the session wrapper passes the
 * chat's binding through this vibe-extended options shape. */
export type VibeStreamOptions = SimpleStreamOptions & {
	/** The chat's persisted CLI-session binding, read fresh per call.
	 * Explicit null = a session chat with no session yet (start one);
	 * absent = one-shot run (the CLI mints and owns its session). A binding
	 * without the thinking field is a legacy record — see planVibeSession. */
	vibeSession?: { id: string; model: string; thinking?: string | null } | null;
	/** Called when this run starts a new CLI session (fresh or rotated),
	 * with the thinking word the session was created under. */
	onVibeSession?: (id: string, thinking: string | null) => void;
};

/** The chat's binding: the persisted id plus the model of its last vibe
 * assistant message (side markers are never assistant, so no noise), and
 * the thinking word the session was created under from the record. A
 * persisted id with no vibe assistant message (the first turn failed
 * before any output) starts fresh rather than resuming unknown state. */
export function vibeSessionBinding(sessionId: string | undefined, thinking: string | null | undefined, messages: readonly Message[]): { id: string; model: string; thinking?: string | null } | null {
	if (!sessionId) return null;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant" || message.provider !== VIBE_PROVIDER) continue;
		return { id: sessionId, model: message.model, thinking };
	}
	return null;
}

/** The server-side session wrapper (the backgroundCaptureStream idiom):
 * injects the chat's CLI-session binding and persistence callback through
 * extended options. Plugin inference and side chats never wrap — their
 * one-shot runs leave the CLI its own session. */
export function withVibeSession(
	streamFn: StreamFunction<Api, SimpleStreamOptions>,
	source: { vibeSession(): { id: string; thinking?: string | null } | undefined; onSession(id: string, thinking: string | null): void },
): StreamFunction<Api, SimpleStreamOptions> {
	return (model, context, options) => {
		if (model.api !== VIBE_API) return streamFn(model, context, options);
		const record = source.vibeSession();
		const sessionOptions: VibeStreamOptions = {
			...options,
			vibeSession: vibeSessionBinding(record?.id, record?.thinking, context.messages),
			onVibeSession: source.onSession,
		};
		return streamFn(model, context, sessionOptions);
	};
}

// ─── turn start ──────────────────────────────────────────────────────────────

function continueLiveVibeRun(turn: VibeTurn, owner: symbol, sessionId: string | undefined, messages: readonly Message[], signal: AbortSignal | undefined): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
	const run = getLiveVibeRun(ids, owner, sessionId);
	if (!(run instanceof VibeRun)) return false;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message): message is ToolResultMessage => message.role === "toolResult");
	// The answer batch must be exactly the held calls, with nothing else
	// tacked on: a steer would be dropped (one-shot runs have no stdin), so
	// the run stops resumably and the resume prompt composes everything.
	if (trailing.length !== results.length || !run.canContinue(owner, sessionId, results)) {
		run.kill();
		return false;
	}
	run.continueRun(turn, results, signal);
	return true;
}

async function startVibeRun(
	runVibe: RunVibe,
	turn: VibeTurn,
	model: Model<Api>,
	context: TranscriptContext,
	options: VibeStreamOptions | undefined,
	owner: symbol,
	env: NodeJS.ProcessEnv,
	dirs: VibeContainmentDirs,
	plan: VibeSessionPlan,
	thinking: string | null,
	remove: VibeRemove,
): Promise<void> {
	let rotated = false;
	let run: VibeRun | undefined;
	const attempt = async (currentPlan: VibeSessionPlan): Promise<void> => {
		if (options?.signal?.aborted) {
			turn.fail(ABORT_MESSAGE, "aborted");
			return;
		}
		const input = toVibeInput(context.messages);
		const bridge = await createVibeToolBridge(input.tools, {
			onCall: () => run?.scheduleAdmission(),
			onError: (error) => run?.fail(error.message),
			onCancel: () => run?.cancelCall(),
		});
		let files: TurnFiles | undefined;
		try {
			files = await createTurnFiles(withWaitRule(input.systemPrompt), dirs, remove);
		} catch (error) {
			// The creation failure is the error the caller needs; closing the
			// bridge is cleanup and must not replace it.
			await bridge.close().catch((closeError: unknown) => diagnoseCleanupFailure("bridge", closeError));
			throw error;
		}
		if (options?.signal?.aborted) {
			turn.fail(ABORT_MESSAGE, "aborted");
			await removeTurnResources(bridge, files, remove);
			return;
		}
		const args = toVibeArgs({
			prompt: toVibePrompt(context.messages, currentPlan.mode === "resume" ? "new-input" : "full-context"),
			model: currentPlan.mode === "resume" ? null : model.id,
			thinking: currentPlan.mode === "resume" ? null : thinking,
			timeLimitSeconds: VIBE_TIME_LIMIT_SECONDS,
			approvalPolicy: "ask",
			systemPromptFile: files.systemPromptFile,
			outputDir: files.outputDir,
			agentSocket: bridge.socketPath,
			sessionId: currentPlan.mode === "new" ? currentPlan.id : undefined,
			resumeId: currentPlan.mode === "resume" ? currentPlan.id : undefined,
		});
		let child: VibeChild;
		try {
			child = await runVibe(args, { cwd: files.cwd, env, signal: options?.signal });
		} catch (error) {
			await removeTurnResources(bridge, files, remove);
			throw error;
		}
		if (!child) {
			turn.fail(VibeError.CliNotFound, "error");
			await removeTurnResources(bridge, files, remove);
			return;
		}
		if (currentPlan.mode === "new") options?.onVibeSession?.(currentPlan.id, thinking);
		// D4: the comparison target — the --model alias for new/one-shot
		// runs; the session's creating model (the record's binding) for
		// resumes, where the CLI pins the model and no flag flies.
		const expectedModel = currentPlan.mode === "resume" ? options?.vibeSession?.model : model.id;
		run = new VibeRun(child, bridge, files, turn, owner, options?.sessionId, currentPlan.mode === "resume" ? currentPlan.id : undefined, () => {
			// Dead session (exit 1, "no session … to resume"): rotate to a
			// fresh session and replay the whole record so the conversation
			// survives. A recovery that fails the same way surfaces honestly.
			if (rotated) {
				turn.fail("vibe CLI session recovery failed", "error");
				return;
			}
			rotated = true;
			void attempt({ mode: "new", id: randomUUID() }).catch((error: unknown) => {
				console.error("vibe CLI session rotation failed:", error);
				turn.fail(START_FAILED_MESSAGE, "error");
			});
		}, remove, expectedModel);
		run.start(options?.signal);
	};
	await attempt(plan);
}

export function createVibeStreamFunction(
	runVibe: RunVibe,
	dirs: VibeContainmentDirs = VIBE_CONTAINMENT_DIRS,
	remove: VibeRemove = rm,
): StreamFunction<Api, SimpleStreamOptions> {
	const owner = Symbol("vibe stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new VibeTurn(stream, model);
		const session = options as VibeStreamOptions | undefined;
		// One thinking word serves the plan comparison and the invocation: the
		// session was created under it, so a change rotates (like a model
		// switch) and resumed runs must not resend the flag.
		const thinking = toVibeThinking(model, options?.reasoning);
		const plan = planVibeSession(session?.vibeSession, model.id, thinking);
		// A held run waiting on tool results continues in-process before any
		// spawn — but only while the chat still wants that session's model and
		// thinking word: a mid-question switch rotates to a fresh session
		// below instead.
		if (plan.mode === "resume" && continueLiveVibeRun(turn, owner, options?.sessionId, context.messages, options?.signal)) return stream;

		startVibeRun(runVibe, turn, model, context, session, owner, toVibeEnv(dirs), dirs, plan, thinking, remove).catch((error: unknown) => {
			console.error("vibe CLI turn failed:", error);
			const aborted = options?.signal?.aborted === true;
			turn.fail(aborted ? ABORT_MESSAGE : error instanceof VibeLaunchError ? error.message : START_FAILED_MESSAGE, aborted ? "aborted" : "error");
		});

		return stream;
	};
}

export const streamVibe = createVibeStreamFunction(createVibeLauncher());
