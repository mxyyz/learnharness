/**
 * The vibe agent-socket tool bridge: a per-run loopback Unix-socket JSON-RPC
 * server that lets a spawned vibe CLI call LearnHarness host tools (design
 * D3). Lifecycle twin of the claude-code MCP bridge — pending-call registry
 * with resolve/cancel/clear, same stream-side dispatch through serverExecute
 * — with only the transport replaced.
 *
 * Protocol (spike-verified on vibe 3.2.3): the CLI opens one connection per
 * request, writes one compact JSON-RPC 2.0 line (camelCase params), reads one
 * line, closes; concurrent requests use concurrent connections, and held
 * calls simply hold the connection. `agent/initialize` is answered with the
 * client's own protocolVersion, the `lh`-namespace tool declarations and
 * `toolTimeoutSeconds`. A `tools/call` reply of `{output}` or
 * `{error: {message}}` is a tool result the model reads; a JSON-RPC error
 * with code -32002 stops the whole run (exit 4, outcome aborted).
 *
 * The socket lives in a 0700 temp directory with mode 0600 and a short path
 * (os tmpdir keeps it well under the ~100-char sun_path budget the spike
 * measured), and is torn down with the run.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { JsonObject, Tool, ToolResultMessage } from "@earendil-works/pi-ai";

export const VIBE_TOOL_NAMESPACE = "lh";
export const VIBE_TOOL_TIMEOUT_SECONDS = 1800;
export const VIBE_ABORT_CODE = -32002;

export const VIBE_IDENTITY_ERROR = "vibe CLI compatibility error: agent-socket calls must include a unique toolCallId";

const VIBE_TOOL_PREFIX = `${VIBE_TOOL_NAMESPACE}.`;
/** How long close() waits for held connections to drain before forcing. */
const CLOSE_GRACE_MS = 250;

export type PendingToolCall = { id: string; name: string; arguments: JsonObject; sessionId: string | null };

type BridgeCallbacks = { onCall(): void; onError(error: Error): void; onCancel?(call: PendingToolCall): void };

export type VibeToolBridge = {
	socketPath: string;
	waitForToolCalls(count: number): Promise<PendingToolCall[]>;
	resolveToolCall(call: PendingToolCall, result: ToolResultMessage): void;
	/** Answer a pending call with -32002: the CLI stops its run aborted. */
	abortToolCall(call: PendingToolCall, message: string): void;
	getPendingToolCalls(): PendingToolCall[];
	close(): Promise<void>;
};

type ToolCallWaiter = { count: number; resolve: (calls: PendingToolCall[]) => void; reject: (error: Error) => void };

/** A JSON-RPC reply body: a result (tool output/error, or the handshake's
 * declaration) or a protocol error. */
type RpcReply = { result?: Record<string, unknown>; error?: { code: number; message: string } };

export function toolNameFromVibe(name: string): string {
	return name.startsWith(VIBE_TOOL_PREFIX) ? name.slice(VIBE_TOOL_PREFIX.length) : name;
}

function resultText(result: ToolResultMessage): string {
	return result.content.map((block) => (block.type === "text" ? block.text : `${block.type} content`)).join("\n");
}

/** One text block becomes the spike's plain string; anything else keeps its
 * blocks; an isError result becomes the tool-error shape the model reads. */
function toVibeReply(result: ToolResultMessage): RpcReply {
	if (result.isError) return { result: { error: { message: resultText(result) } } };
	const [only] = result.content;
	if (result.content.length === 1 && only?.type === "text") return { result: { output: only.text } };
	return {
		result: {
			output: result.content.map((block) => block.type === "text"
				? { type: "text", text: block.text }
				: { type: "image", data: block.data, mimeType: block.mimeType }),
		},
	};
}

function toVibeTool(tool: Tool) {
	return {
		namespace: VIBE_TOOL_NAMESPACE,
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters,
		modelAccess: "direct",
		defaultPermission: "always",
	};
}

/** Pending-call registry: the lifecycle twin of the claude-code bridge's
 * queue. Cancellation arrives as a dropped connection, not an abort signal. */
class ToolCallQueue {
	private readonly replies = new Map<PendingToolCall, (reply: RpcReply) => void>();
	private waiters: ToolCallWaiter[] = [];

	add(call: PendingToolCall, reply: (payload: RpcReply) => void): void {
		this.replies.set(call, reply);
		this.wakeWaiters();
	}

	cancel(call: PendingToolCall, onCancel?: (call: PendingToolCall) => void): void {
		const settle = this.replies.get(call);
		if (!settle) return;
		this.replies.delete(call);
		settle({ result: { error: { message: "vibe CLI closed the connection" } } });
		onCancel?.(call);
	}

	waitFor(count: number): Promise<PendingToolCall[]> {
		return new Promise((resolve, reject) => {
			this.waiters.push({ count, resolve, reject });
			this.wakeWaiters();
		});
	}

	resolve(call: PendingToolCall, result: ToolResultMessage): void {
		this.deliver(call, toVibeReply(result));
	}

	abort(call: PendingToolCall, message: string): void {
		this.deliver(call, { error: { code: VIBE_ABORT_CODE, message } });
	}

	list(): PendingToolCall[] {
		return [...this.replies.keys()];
	}

	clear(): void {
		for (const settle of this.replies.values()) {
			settle({ result: { error: { message: "vibe tool bridge closed" } } });
		}
		this.replies.clear();

		for (const waiter of this.waiters) waiter.reject(new Error("vibe tool bridge closed"));
		this.waiters = [];
	}

	private deliver(call: PendingToolCall, reply: RpcReply): void {
		const settle = this.replies.get(call);
		if (!settle) return;
		this.replies.delete(call);
		settle(reply);
	}

	private wakeWaiters(): void {
		const calls = this.list();

		const ready = this.waiters.filter((waiter) => calls.length >= waiter.count);
		this.waiters = this.waiters.filter((waiter) => calls.length < waiter.count);

		for (const waiter of ready) waiter.resolve(calls);
	}
}

type RpcRequest = {
	id: number;
	method: string;
	params?: {
		protocolVersion?: unknown;
		vibeVersion?: unknown;
		callbackId?: unknown;
		name?: unknown;
		input?: unknown;
		toolCallId?: unknown;
		caller?: { sessionId?: unknown } | null;
	};
};

function createSocketServer(tools: Tool[], queue: ToolCallQueue, callbacks?: BridgeCallbacks): net.Server {
	const declared = new Set(tools.map((tool) => tool.name));
	const seenIds = new Set<string>();

	return net.createServer((conn) => {
		const pendingOnConnection = new Set<PendingToolCall>();
		let buffer = "";

		conn.on("close", () => {
			for (const call of pendingOnConnection) queue.cancel(call, callbacks?.onCancel);
		});

		conn.on("data", (chunk) => {
			buffer += String(chunk);
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line) continue;
				try {
					handle(JSON.parse(line) as RpcRequest);
				} catch (error) {
					conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `parse error: ${String(error)}` } })}\n`);
				}
			}
		});

		function send(id: number, reply: RpcReply): void {
			conn.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
		}

		function handle(request: RpcRequest): void {
			if (request.method === "agent/initialize") {
				const version = request.params?.protocolVersion;
				if (version !== 2) {
					const message = `unsupported agent-socket protocolVersion ${JSON.stringify(version)}`;
					callbacks?.onError(new Error(message));
					send(request.id, { error: { code: -32602, message } });
					return;
				}
				send(request.id, {
					result: { protocolVersion: 2, tools: tools.map(toVibeTool), toolTimeoutSeconds: VIBE_TOOL_TIMEOUT_SECONDS },
				});
				return;
			}

			if (request.method === "tools/call") {
				const params = request.params ?? {};
				const id = typeof params.toolCallId === "string" ? params.toolCallId : "";
				if (!id.trim() || seenIds.has(id)) {
					callbacks?.onError(new Error(VIBE_IDENTITY_ERROR));
					send(request.id, { error: { code: -32602, message: VIBE_IDENTITY_ERROR } });
					return;
				}
				const name = typeof params.name === "string" ? toolNameFromVibe(params.name) : "";
				if (!declared.has(name)) {
					const error = new Error("vibe CLI requested an undeclared harness tool");
					callbacks?.onError(error);
					send(request.id, { error: { code: -32602, message: error.message } });
					return;
				}
				const input = params.input ?? {};
				if (typeof input !== "object" || input === null || Array.isArray(input)) {
					const error = new Error("agent-socket tools/call input must be an object");
					callbacks?.onError(error);
					send(request.id, { error: { code: -32602, message: error.message } });
					return;
				}
				seenIds.add(id);
				const call: PendingToolCall = {
					id,
					name,
					arguments: input as JsonObject,
					sessionId: typeof params.caller?.sessionId === "string" ? params.caller.sessionId : null,
				};
				pendingOnConnection.add(call);
				queue.add(call, (reply) => {
					send(request.id, reply);
					conn.end();
				});
				callbacks?.onCall();
				return;
			}

			send(request.id, { error: { code: -32601, message: `method not found: ${request.method}` } });
		}
	});
}

function listen(server: net.Server, socketPath: string): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
}

function closeServer(server: net.Server, connections: Set<net.Socket>): Promise<void> {
	return new Promise((resolve) => {
		// Held connections (a CLI that died without answering) must not hang
		// teardown: after the grace, force them closed.
		const force = setTimeout(() => {
			for (const conn of connections) conn.destroy();
		}, CLOSE_GRACE_MS);
		server.close(() => {
			clearTimeout(force);
			resolve();
		});
	});
}

export async function createVibeToolBridge(tools: Tool[], callbacks?: BridgeCallbacks): Promise<VibeToolBridge> {
	const queue = new ToolCallQueue();
	const server = createSocketServer(tools, queue, callbacks);
	const connections = new Set<net.Socket>();
	server.on("connection", (conn) => {
		connections.add(conn);
		conn.on("close", () => connections.delete(conn));
	});

	// mkdtemp is 0700 by default; chmod documents the containment the socket needs.
	const socketDir = mkdtempSync(join(tmpdir(), "lh-vibe-"));
	chmodSync(socketDir, 0o700);
	const socketPath = join(socketDir, "agent.sock");
	try {
		await listen(server, socketPath);
	} catch (error) {
		server.close();
		rmSync(socketDir, { recursive: true, force: true });
		throw error;
	}
	chmodSync(socketPath, 0o600);

	return {
		socketPath,
		waitForToolCalls: (count) => queue.waitFor(count),
		resolveToolCall: (call, result) => queue.resolve(call, result),
		abortToolCall: (call, message) => queue.abort(call, message),
		getPendingToolCalls: () => queue.list(),
		close: async () => {
			queue.clear();
			await closeServer(server, connections);
			rmSync(dirname(socketPath), { recursive: true, force: true });
		},
	};
}
