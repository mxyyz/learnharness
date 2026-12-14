/**
 * POST /api/stt/transcribe — the custom endpoint's batch leg (custom STT
 * endpoint change, 2026-12-14): the wire shape to `<base>/v1/audio/
 * transcriptions` (multipart file + response_format=json + pass-through
 * language), the bound Authorization, upstream error mapping, the honest
 * unconfigured reason, and the 12 MiB request bound (D6). Mirrors the
 * token-route suite's harness; no network — the upstream fetch is stubbed.
 * No key material may appear in any response body (task 3.2).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { after, afterEach, describe, it } from "node:test";

const originalFetch = globalThis.fetch;
const originalAuthFile = process.env.LH_AUTH_FILE;
const originalDataDir = process.env.LH_DATA_DIR;
const originalDeepgramKey = process.env.DEEPGRAM_API_KEY;
const originalIgnoreEnvKeys = process.env.LH_IGNORE_ENV_KEYS;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-stt-transcribe-"));
process.env.LH_AUTH_FILE = path.join(tmpDir, "auth.json");
process.env.LH_DATA_DIR = tmpDir;
delete process.env.DEEPGRAM_API_KEY;
delete process.env.LH_IGNORE_ENV_KEYS;
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { POST } = await import("../app/api/stt/transcribe/route.ts");
const { SETTINGS_FILE, AUTH_FILE } = await import("../config.ts");
const { persistCustomSttAuth } = await import("../src/server/stt-auth.ts");
const { authEnvRecord } = await import("../src/core/auth-env.ts");
const { CUSTOM_STT } = await import("../src/core/auth-keys.ts");
const { STT_MAX_TRANSCRIBE_BYTES } = await import("../src/core/stt.ts");

/** The renderer's exact payload shape (the group-4 WAV wrapper): a minimal
 *  44-byte RIFF/WAVE PCM16/16 kHz/mono header + samples. */
function wav(samples = 160) {
	const out = new Uint8Array(44 + samples * 2);
	const view = new DataView(out.buffer);
	out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
	view.setUint32(4, 36 + samples * 2, true);
	out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
	out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, 16000, true);
	view.setUint32(28, 32000, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	out.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
	view.setUint32(40, samples * 2, true);
	return out;
}

function connect(mode: "keyless" | "apiKey", baseUrl = "http://localhost:8080", key?: string) {
	const id = randomBytes(16).toString("hex");
	persistCustomSttAuth({ version: 1, id, baseUrl, authMode: mode, ...(key ? { fileKeyBaseUrl: baseUrl } : {}) }, mode === "apiKey" ? key : undefined);
	fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, dictation: { language: "pl", custom: { baseUrl, authMode: mode, credentialBindingId: id } } }));
}
const unconfigured = () => fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1 }));
const post = (body: BodyInit, query = "") => POST(new Request(`http://localhost/api/stt/transcribe${query}`, { method: "POST", body }));

let capturedUrl = "";
let capturedInit: RequestInit | undefined;
let fetchCalls = 0;
function stubFetch(handler: () => Response = () => Response.json({ text: "hello world" })) {
	fetchCalls = 0;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		fetchCalls++;
		capturedUrl = String(input);
		capturedInit = init;
		return handler();
	}) as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	fs.writeFileSync(AUTH_FILE, "{}");
	delete process.env[CUSTOM_STT.envVar];
	authEnvRecord().fillGap.delete(CUSTOM_STT.envVar);
});
after(() => {
	globalThis.fetch = originalFetch;
	if (originalAuthFile === undefined) delete process.env.LH_AUTH_FILE; else process.env.LH_AUTH_FILE = originalAuthFile;
	if (originalDataDir === undefined) delete process.env.LH_DATA_DIR; else process.env.LH_DATA_DIR = originalDataDir;
	if (originalDeepgramKey === undefined) delete process.env.DEEPGRAM_API_KEY; else process.env.DEEPGRAM_API_KEY = originalDeepgramKey;
	if (originalIgnoreEnvKeys === undefined) delete process.env.LH_IGNORE_ENV_KEYS; else process.env.LH_IGNORE_ENV_KEYS = originalIgnoreEnvKeys;
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("POST /api/stt/transcribe", () => {
	it("returns the honest reason with 503 when no provider is configured, without reading the body", async () => {
		unconfigured();
		stubFetch();
		const res = await post(wav());
		const body = (await res.json()) as { message?: string };
		assert.equal(res.status, 503);
		assert.equal(fetchCalls, 0);
		assert.match(body.message ?? "", /no dictation provider configured/);
	});

	it("forwards the WAV once as the OpenAI-transcriptions multipart request and returns its text", async () => {
		connect("keyless");
		stubFetch();
		const audio = wav();
		const res = await post(audio, "?language=pl");
		const body = (await res.json()) as { text?: string };
		assert.equal(res.status, 200);
		assert.equal(body.text, "hello world");
		assert.equal(capturedUrl, "http://localhost:8080/v1/audio/transcriptions");
		assert.equal(capturedInit?.method, "POST");
		assert.equal(capturedInit?.redirect, "manual");
		assert.ok(capturedInit?.signal instanceof AbortSignal, "the renderer's abort propagates to the upstream request");
		assert.equal(new Headers(capturedInit?.headers).get("authorization"), null, "keyless local servers get no Authorization");
		const form = capturedInit?.body as FormData;
		assert.ok(form instanceof FormData);
		assert.equal(form.get("response_format"), "json");
		assert.equal(form.get("language"), "pl");
		const file = form.get("file") as Blob;
		assert.equal(file.type, "audio/wav");
		assert.equal(file.size, audio.byteLength);
	});

	it("the multilingual preference omits the language field; an absent param means auto-detect too", async () => {
		connect("keyless");
		stubFetch();
		await post(wav(), "?language=multi");
		assert.equal((capturedInit?.body as FormData).get("language"), null);
		await post(wav());
		assert.equal((capturedInit?.body as FormData).get("language"), null);
	});

	it("an apiKey endpoint forwards the bound key as Bearer — never to a mismatched URL", async () => {
		connect("apiKey", "http://localhost:8080", "fixture-bound-key-123456");
		stubFetch();
		const res = await post(wav(), "?language=pl");
		assert.equal(res.status, 200);
		assert.equal(new Headers(capturedInit?.headers).get("authorization"), "Bearer fixture-bound-key-123456");
		// A stale nonce (the settings record points elsewhere) never authorizes.
		const stale = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
		stale.dictation.custom.credentialBindingId = "f00d".repeat(8);
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify(stale));
		const refused = await post(wav(), "?language=pl");
		assert.equal(refused.status, 503, "an unbound endpoint refuses rather than forwarding the key");
		assert.equal(fetchCalls, 1);
	});

	it("rejects an unsupported language before any upload", async () => {
		connect("keyless");
		stubFetch();
		const res = await post(wav(), "?language=xx");
		assert.equal(res.status, 400);
		assert.equal(fetchCalls, 0);
	});

	it("refuses an oversized upload with 413 instead of sending it", async () => {
		connect("keyless");
		stubFetch();
		const res = await post(new Uint8Array(STT_MAX_TRANSCRIBE_BYTES + 1));
		const body = (await res.json()) as { message?: string };
		assert.equal(res.status, 413);
		assert.equal(fetchCalls, 0);
		assert.match(body.message ?? "", /12 MiB/);
	});

	it("refuses a non-WAV or empty body before any upload", async () => {
		connect("keyless");
		stubFetch();
		assert.equal((await post(new Uint8Array(64))).status, 400);
		assert.equal((await post(new Uint8Array(0))).status, 400);
		assert.equal(fetchCalls, 0);
	});

	it("maps upstream 401 to actionable guidance for keyed and keyless endpoints", async () => {
		connect("apiKey", "http://localhost:8080", "fixture-bound-key-123456");
		stubFetch(() => new Response("Invalid API key", { status: 401 }));
		let body = (await (await post(wav())).json()) as { message?: string };
		assert.match(body.message ?? "", /rejected the key \(401\)/);
		assert.match(body.message ?? "", /Settings → Providers → Dictation/);
		assert.ok(!JSON.stringify(body).includes("fixture-bound-key-123456"));

		connect("keyless");
		stubFetch(() => new Response("Unauthorized", { status: 403 }));
		body = (await (await post(wav())).json()) as { message?: string };
		assert.match(body.message ?? "", /requires an API key \(403\)/);
	});

	it("bounds upstream error detail and never echoes the stored key (task 3.2)", async () => {
		connect("apiKey", "http://localhost:8080", "fixture-bound-key-123456");
		stubFetch(() => new Response(`server saw Bearer fixture-bound-key-123456 and ${"detail ".repeat(100)}`, { status: 500 }));
		const res = await post(wav());
		const body = (await res.json()) as { message?: string };
		assert.equal(res.status, 502);
		assert.match(body.message ?? "", /failed \(500\)/);
		assert.ok((body.message ?? "").length <= 200 + 60);
		assert.ok(!JSON.stringify(body).includes("fixture-bound-key-123456"), "the key never appears in any response body");
	});

	it("returns 502 when the endpoint answers without transcript text", async () => {
		connect("keyless");
		for (const handler of [() => Response.json({}), () => Response.json({ text: 3 }), () => new Response("not json at all")]) {
			stubFetch(handler);
			const res = await post(wav());
			const body = (await res.json()) as { message?: string };
			assert.equal(res.status, 502);
			assert.match(body.message ?? "", /no transcript text/);
		}
	});

	it("returns 502 when the endpoint is unreachable", async () => {
		connect("keyless");
		stubFetch(() => {
			throw new Error("network down");
		});
		const res = await post(wav());
		const body = (await res.json()) as { message?: string };
		assert.equal(res.status, 502);
		assert.match(body.message ?? "", /unreachable/);
	});

	it("reports cancellation when the renderer aborts the run mid-flight", async () => {
		connect("keyless");
		const controller = new AbortController();
		controller.abort();
		stubFetch(() => {
			if (controller.signal.aborted) throw Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
			return Response.json({ text: "late" });
		});
		const res = await POST(new Request("http://localhost/api/stt/transcribe", { method: "POST", body: wav(), signal: controller.signal }));
		const body = (await res.json()) as { message?: string };
		assert.equal(res.status, 502);
		assert.match(body.message ?? "", /canceled/);
	});

	describe("?test=1 — the editor's explicit endpoint test (owner follow-up, 2026-12-14)", () => {
		it("refuses honestly with 503 when nothing is configured to test", async () => {
			unconfigured();
			stubFetch();
			const res = await post(wav(), "?test=1");
			const body = (await res.json()) as { message?: string };
			assert.equal(res.status, 503);
			assert.equal(fetchCalls, 0, "the test never reaches an endpoint when none is configured");
			assert.match(body.message ?? "", /connect one first/);
		});

		it("tests the configured endpoint regardless of the active pin or a Deepgram key", async () => {
			process.env.DEEPGRAM_API_KEY = "deepgram-env-fixture-key-0123";
			connect("keyless");
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, dictation: { language: "pl", provider: "deepgram", custom: { baseUrl: "http://localhost:8080", authMode: "keyless", credentialBindingId: "x".repeat(32) } } }));
			stubFetch();
			const res = await post(wav(), "?test=1");
			const body = (await res.json()) as { text?: string };
			assert.equal(res.status, 200, "the pin never blocks an explicit endpoint test");
			assert.equal(body.text, "hello world");
			assert.equal(capturedUrl, "http://localhost:8080/v1/audio/transcriptions");
		});

		it("surfaces the endpoint's own error (the 404 case) instead of a generic message", async () => {
			connect("keyless");
			stubFetch(() => Response.json({ error: { message: "no such route" } }, { status: 404 }));
			const res = await post(wav(), "?test=1");
			const body = (await res.json()) as { message?: string };
			assert.equal(res.status, 502);
			assert.match(body.message ?? "", /\(404\)/);
			assert.match(body.message ?? "", /no such route/);
		});
	});
});
