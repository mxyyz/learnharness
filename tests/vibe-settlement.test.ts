/**
 * Rename-only settlement for the vibe provider (design D5): message and
 * turn-usage writes commit by rename while the fake CLI runs. The turn is a
 * real chat-handler turn with the fake-vibe seam; the write options are
 * captured at the store seam, not re-derived — whatever the handler passes
 * is what the store applies.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { RunVibe, VibeContainmentDirs } from "../src/agent/vibe/stream.ts";
import type { PiEngine } from "../src/agent/models.ts";

// Opt-in and version-probe state must not race another test process's
// settings record, and the record writes must land in an isolated data dir.
const testData = mkdtempSync(join(tmpdir(), "lh-vibe-settle-data-"));
process.env.LH_DATA_DIR = testData;
test.after(() => rmSync(testData, { recursive: true, force: true }));

const FAKE_VIBE = fileURLToPath(new URL("./fixtures/vibe/fake-vibe.mjs", import.meta.url));
const TURN_TIMEOUT_MS = 8000;
const USER_ECHO = JSON.stringify({ fake: "user-echo" });
const REPLY = JSON.stringify({ fake: "reply", text: "the settled reply" });

const { PATHS, SETTINGS_FILE } = await import("../config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { refreshVibeInstallation } = await import("../src/server/vibe-config.ts");
const { VIBE_MODELS } = await import("../src/agent/vibe/provider.ts");
const { createVibeStreamFunction } = await import("../src/agent/vibe/stream.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { chatStore } = await import("../src/store/chats.ts");

type FakeRun = { runVibe: RunVibe; calls: { args: string[]; cwd: string }[]; dirs: VibeContainmentDirs };

function createFakeRun(t: TestContext): FakeRun {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-settle-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dirs: VibeContainmentDirs = { journals: join(dir, "journals"), runs: join(dir, "runs") };

	const calls: FakeRun["calls"] = [];
	const runVibe: RunVibe = (args, options) => {
		const scenarioFile = join(dir, `scenario-${calls.length}.jsonl`);
		writeFileSync(scenarioFile, `${[USER_ECHO, REPLY].join("\n")}\n`);
		const child = spawn(process.execPath, [FAKE_VIBE, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_VIBE_SCENARIO: scenarioFile },
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
		t.after(() => child.kill("SIGKILL"));
		calls.push({ args, cwd: options.cwd });
		return child;
	};
	return { runVibe, calls, dirs };
}

/** A discovered, minimum-meeting vibe on PATH so the key-presence gate sees
 * an available provider; the injected Node fake-CLI seam does all real work. */
function putVibeOnPath(t: TestContext): void {
	const dir = mkdtempSync(join(tmpdir(), "lh-vibe-settle-path-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const marker = join(dir, process.platform === "win32" ? "vibe.exe" : "vibe");
	writeFileSync(marker, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "vibe 3.2.3"; fi\n', { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
	t.after(() => { if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath; });
}

function createVibeChat(t: TestContext): string {
	const settings = readSettings();
	writeSettings({ ...(settings ?? { version: 1 }), vibe: { enabled: true } });
	t.after(() => { if (settings) writeSettings(settings); else rmSync(SETTINGS_FILE, { force: true }); });
	const chat = chatStore.createChat("Vibe: rename-only settlement");
	chatStore.saveSettings(chat.id, { model: { provider: "vibe", id: VIBE_MODELS.find((candidate) => candidate.id === "mistral-large-4-0")!.id } });
	t.after(() => unlinkSync(join(PATHS.chats, `${chat.id}.json`)));
	return chat.id;
}

function createAgentFactory(fakeRun: FakeRun): Parameters<typeof handleChatRequest>[1] {
	const model = VIBE_MODELS.find((candidate) => candidate.id === "mistral-large-4-0")!;
	const stream = createVibeStreamFunction(fakeRun.runVibe, fakeRun.dirs);
	const engine: PiEngine = { model, streamFn: stream };
	return (options) => createTeacherAgent(undefined, { ...options, engine });
}

async function runChatTurn(chatId: string, input: object, agentFactory: Parameters<typeof handleChatRequest>[1]): Promise<string> {
	const request = new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});

	const ack = await handleChatRequest(request, agentFactory);
	assert.equal(ack.status, 200, await ack.clone().text());

	const handle = runningTurn(chatId);
	const wire = handle ? await new Response(handle.subscribe()).text() : "";

	const deadline = Date.now() + TURN_TIMEOUT_MS;
	while (isTurnRunning(chatId)) {
		assert.ok(Date.now() < deadline, "turn did not settle");
		await sleep(10);
	}
	return wire;
}

type WriteCapture = { messages: number; options: unknown };

test("vibe message and turn-usage writes commit by rename while the fake CLI runs (D5)", async (t) => {
	putVibeOnPath(t);
	const fakeRun = createFakeRun(t);
	const chatId = createVibeChat(t);
	// The key-presence gate reads the probed installation, not a live probe
	// of the seam: prime it once, against the PATH marker.
	await refreshVibeInstallation();

	const saveMessages = chatStore.saveMessages;
	const appendTurnUsage = chatStore.appendTurnUsage;
	const writes: { save?: WriteCapture; usage?: WriteCapture } = {};
	try {
		chatStore.saveMessages = (id, messages, options) => {
			if (id === chatId) writes.save = { messages: messages.length, options };
			return saveMessages.call(chatStore, id, messages, options);
		};
		chatStore.appendTurnUsage = (id, entry, options) => {
			if (id === chatId) writes.usage = { messages: 0, options };
			return appendTurnUsage.call(chatStore, id, entry, options);
		};

		const wire = await runChatTurn(chatId, { type: "text", text: "teach me settlement" }, createAgentFactory(fakeRun));
		assert.match(wire, /the settled reply/, "the fake CLI's reply streamed");
		assert.equal(fakeRun.calls.length, 1, "one live run");

		// Every write of the live conversation — the write-ahead input
		// persist, the turn settlement, and the turn-usage append — carries
		// the rename-only option. A held rename then fails loudly instead of
		// tearing the record the live CLI session depends on.
		assert.ok(writes.save, "a message write happened during the live turn");
		assert.deepEqual(writes.save.options, { nativeSettlement: true });
		assert.ok(writes.usage, "the turn-usage write happened");
		assert.deepEqual(writes.usage.options, { nativeSettlement: true });

		const record = chatStore.getChat(chatId)!;
		assert.ok(record.messages.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("the settled reply")), "the reply is in the record");
	} finally {
		chatStore.saveMessages = saveMessages;
		chatStore.appendTurnUsage = appendTurnUsage;
	}
});
