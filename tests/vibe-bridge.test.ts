/**
 * The vibe agent-socket tool bridge (src/agent/vibe/bridge.ts). A plain
 * node:net JSON-RPC client plays the CLI role, so the handshake declaration,
 * the pending-call registry with caller attribution, tool-error replies, the
 * -32002 abort, and run teardown are all exercised end to end (design D3).
 */
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import * as net from "node:net";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { createVibeToolBridge, toolNameFromVibe, VIBE_IDENTITY_ERROR, type VibeToolBridge } from "../src/agent/vibe/bridge.ts";

const READ_TOOL: Tool = { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) };
const SCREENSHOT_TOOL: Tool = { name: "screenshot", description: "Capture the screen", parameters: Type.Object({}) };

type RpcRequest = { id: number; method: string; params?: Record<string, unknown> };

/** One connection per request, like the CLI: write a line, read a line. */
function rpc(bridge: VibeToolBridge, request: RpcRequest): Promise<any> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(bridge.socketPath);
		let buffer = "";
		socket.on("error", reject);
		socket.on("connect", () => socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`));
		socket.on("data", (chunk) => {
			buffer += String(chunk);
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			resolve(JSON.parse(buffer.slice(0, newline)));
			socket.end();
		});
		socket.on("close", () => reject(new Error("connection closed without a reply")));
	});
}

/** A held call whose reply can be awaited while the test keeps control. */
function holdCall(
	bridge: VibeToolBridge,
	id: number,
	toolCallId: string,
	name = "lh.read",
	input: Record<string, unknown> = { path: "notes.md" },
	sessionId = "session-a",
) {
	const socket = net.connect(bridge.socketPath);
	const reply = new Promise<any>((resolve, reject) => {
		socket.on("error", reject);
		socket.on("close", () => reject(new Error("connection closed without a reply")));
		socket.on("data", (chunk) => {
			const text = String(chunk);
			const newline = text.indexOf("\n");
			if (newline < 0) return;
			resolve(JSON.parse(text.slice(0, newline)));
			socket.end();
		});
	});
	socket.on("connect", () => {
		socket.write(`${JSON.stringify({
			jsonrpc: "2.0", id, method: "tools/call",
			params: { callbackId: `cb-${toolCallId}`, name, input, toolCallId, caller: { sessionId, rootSessionId: sessionId, parentSessionId: sessionId } },
		})}\n`);
	});
	return { socket, reply };
}

function toolResult(content: ToolResultMessage["content"], isError = false): ToolResultMessage {
	return { role: "toolResult", toolCallId: "call-1", toolName: "read", content, isError, timestamp: 0 };
}

test("agent/initialize echoes protocolVersion 2, declares direct lh tools, and fails closed otherwise", async (t) => {
	const failures: string[] = [];
	const bridge = await createVibeToolBridge([READ_TOOL, SCREENSHOT_TOOL], { onCall: () => {}, onError: (error) => failures.push(error.message) });
	t.after(() => bridge.close());

	const reply = await rpc(bridge, { id: 1, method: "agent/initialize", params: { protocolVersion: 2, vibeVersion: "3.2.3" } });
	assert.deepEqual(reply, {
		jsonrpc: "2.0", id: 1,
		result: {
			protocolVersion: 2,
			toolTimeoutSeconds: 1800,
			tools: [
				{ namespace: "lh", name: "read", description: "Read a file", inputSchema: JSON.parse(JSON.stringify(READ_TOOL.parameters)), modelAccess: "direct", defaultPermission: "always" },
				{ namespace: "lh", name: "screenshot", description: "Capture the screen", inputSchema: JSON.parse(JSON.stringify(SCREENSHOT_TOOL.parameters)), modelAccess: "direct", defaultPermission: "always" },
			],
		},
	});

	// D3 containment: a 0600 socket inside a 0700 dir, short enough for sun_path.
	assert.equal(statSync(bridge.socketPath).mode & 0o777, 0o600);
	assert.equal(statSync(dirname(bridge.socketPath)).mode & 0o777, 0o700);
	assert.ok(bridge.socketPath.length < 100, bridge.socketPath);

	const future = await rpc(bridge, { id: 2, method: "agent/initialize", params: { protocolVersion: 3, vibeVersion: "4.0.0" } });
	assert.equal(future.error.code, -32602);
	assert.match(future.error.message, /protocolVersion/);

	const unknownMethod = await rpc(bridge, { id: 3, method: "workspace/configure", params: {} });
	assert.equal(unknownMethod.error.code, -32601);

	assert.deepEqual(failures, [future.error.message]);
});

test("tools/call stays pending until resolved; the reply carries output and the call carries caller attribution", async (t) => {
	const bridge = await createVibeToolBridge([READ_TOOL], { onCall: () => {}, onError: (error) => { throw error; } });
	t.after(() => bridge.close());

	const held = holdCall(bridge, 7, "call-1");
	const [call] = await bridge.waitForToolCalls(1);
	assert.ok(call);
	assert.deepEqual(call, { id: "call-1", name: "read", arguments: { path: "notes.md" }, sessionId: "session-a" });
	assert.deepEqual(bridge.getPendingToolCalls(), [call]);

	await sleep(20);
	bridge.resolveToolCall(call, toolResult([{ type: "text", text: "# Notes" }]));

	assert.deepEqual(await held.reply, { jsonrpc: "2.0", id: 7, result: { output: "# Notes" } });
	assert.deepEqual(bridge.getPendingToolCalls(), []);
});

test("an isError result becomes the tool-error shape the model reads; mixed content keeps its blocks", async (t) => {
	const bridge = await createVibeToolBridge([READ_TOOL]);
	t.after(() => bridge.close());

	const failed = holdCall(bridge, 9, "call-1");
	const [failedCall] = await bridge.waitForToolCalls(1);
	assert.ok(failedCall);
	bridge.resolveToolCall(failedCall, toolResult([{ type: "text", text: "ENOENT" }], true));
	assert.deepEqual(await failed.reply, { jsonrpc: "2.0", id: 9, result: { error: { message: "ENOENT" } } });

	const mixed = holdCall(bridge, 10, "call-2");
	const [mixedCall] = await bridge.waitForToolCalls(1);
	assert.ok(mixedCall);
	bridge.resolveToolCall(mixedCall, toolResult([
		{ type: "text", text: "# Notes" },
		{ type: "image", data: "AAAA", mimeType: "image/png" },
	]));
	assert.deepEqual((await mixed.reply).result, {
		output: [
			{ type: "text", text: "# Notes" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
	});
});

test("waitForToolCalls resolves once that many calls are pending, in arrival order", async (t) => {
	const bridge = await createVibeToolBridge([READ_TOOL, SCREENSHOT_TOOL]);
	t.after(() => bridge.close());

	let waited = false;
	const waiting = bridge.waitForToolCalls(2).finally(() => { waited = true; });

	const first = holdCall(bridge, 1, "call-1", "lh.read", { path: "a.md" }, "session-a");
	await sleep(20);
	assert.equal(waited, false);

	const second = holdCall(bridge, 2, "call-2", "lh.screenshot", {}, "session-b");

	assert.deepEqual(await waiting, [
		{ id: "call-1", name: "read", arguments: { path: "a.md" }, sessionId: "session-a" },
		{ id: "call-2", name: "screenshot", arguments: {}, sessionId: "session-b" },
	]);

	for (const call of bridge.getPendingToolCalls()) bridge.resolveToolCall(call, toolResult([{ type: "text", text: "done" }]));
	await Promise.all([first.reply, second.reply]);
});

test("missing, reused, malformed, and undeclared identities are rejected rather than matched", async (t) => {
	const failures: string[] = [];
	const bridge = await createVibeToolBridge([READ_TOOL], { onCall: () => {}, onError: (error) => failures.push(error.message) });
	t.after(() => bridge.close());

	const missing = await rpc(bridge, { id: 1, method: "tools/call", params: { name: "lh.read", input: {}, caller: { sessionId: "s" } } });
	assert.deepEqual(missing.error, { code: -32602, message: VIBE_IDENTITY_ERROR });

	const first = holdCall(bridge, 2, "call-1");
	const [call] = await bridge.waitForToolCalls(1);
	assert.ok(call);
	bridge.resolveToolCall(call, toolResult([{ type: "text", text: "first" }]));
	await first.reply;

	const reused = await rpc(bridge, { id: 3, method: "tools/call", params: { toolCallId: "call-1", name: "lh.read", input: {} } });
	assert.deepEqual(reused.error, { code: -32602, message: VIBE_IDENTITY_ERROR });

	const malformed = await rpc(bridge, { id: 4, method: "tools/call", params: { toolCallId: "call-2", name: "lh.read", input: "not an object" } });
	assert.deepEqual(malformed.error, { code: -32602, message: "agent-socket tools/call input must be an object" });

	const undeclared = await rpc(bridge, { id: 5, method: "tools/call", params: { toolCallId: "call-3", name: "lh.dangerous", input: {} } });
	assert.match(undeclared.error.message, /undeclared harness tool/);

	assert.equal(bridge.getPendingToolCalls().length, 0);
	assert.deepEqual(failures, [VIBE_IDENTITY_ERROR, VIBE_IDENTITY_ERROR, malformed.error.message, undeclared.error.message]);
});

test("answering a pending call with -32002 aborts that run's call and records the reason", async (t) => {
	const bridge = await createVibeToolBridge([READ_TOOL]);
	t.after(() => bridge.close());

	const held = holdCall(bridge, 5, "call-1");
	const [call] = await bridge.waitForToolCalls(1);
	assert.ok(call);

	bridge.abortToolCall(call, "learner stopped the run");

	assert.deepEqual(await held.reply, { jsonrpc: "2.0", id: 5, error: { code: -32002, message: "learner stopped the run" } });
	assert.deepEqual(bridge.getPendingToolCalls(), []);
});

test("close settles every pending call, rejects waiters, and removes the socket", async (t) => {
	const bridge = await createVibeToolBridge([READ_TOOL]);

	const held = holdCall(bridge, 1, "call-1");
	void held.reply.catch(() => {}); // this test destroys the call; no reply is expected
	const waiting = bridge.waitForToolCalls(2);
	await bridge.waitForToolCalls(1);

	const closed = bridge.close();
	// Attach the waiter assertion before awaiting anything else, so the
	// rejection clear() produces never sits unhandled.
	const waitingRejected = assert.rejects(waiting, /vibe tool bridge closed/);
	const reply = await held.reply;
	assert.deepEqual(reply, { jsonrpc: "2.0", id: 1, result: { error: { message: "vibe tool bridge closed" } } });
	held.socket.end();
	await closed;
	await waitingRejected;
	assert.deepEqual(bridge.getPendingToolCalls(), []);
	assert.equal(existsSync(bridge.socketPath), false);
	await assert.rejects(
		new Promise((_, reject) => {
			const socket = net.connect(bridge.socketPath);
			socket.on("error", reject);
		}),
		(error: { code?: string }) => error.code === "ENOENT" || error.code === "ECONNREFUSED",
	);
});

test("a call whose connection drops is cancelled and never blocks the queue", async (t) => {
	const cancelled: string[] = [];
	const bridge = await createVibeToolBridge([READ_TOOL], { onCall: () => {}, onError: (error) => { throw error; }, onCancel: (call) => cancelled.push(call.id) });
	t.after(() => bridge.close());

	const held = holdCall(bridge, 1, "call-1");
	void held.reply.catch(() => {}); // this call is dropped; no reply ever arrives
	const [call] = await bridge.waitForToolCalls(1);
	assert.ok(call);

	held.socket.destroy();
	await sleep(20);
	assert.deepEqual(bridge.getPendingToolCalls(), []);
	assert.deepEqual(cancelled, ["call-1"]);

	const next = holdCall(bridge, 2, "call-2");
	const [second] = await bridge.waitForToolCalls(1);
	assert.ok(second);
	bridge.resolveToolCall(second, toolResult([{ type: "text", text: "recovered" }]));
	assert.deepEqual((await next.reply).result, { output: "recovered" });
});

test("toolNameFromVibe strips the bridge prefix", () => {
	assert.equal(toolNameFromVibe("lh.read"), "read");
	assert.equal(toolNameFromVibe("read"), "read");
});
