/**
 * The dictation custom STT endpoint (custom STT endpoint change, 2026-12-14):
 * the provider resolver (the auto decision — Deepgram first, explicit pin,
 * no silent fallback), GET /api/stt/status, and the endpoint mutation pair's
 * crash discipline — mirroring the chat custom provider's suites
 * (custom-provider-boundaries.test.ts): stale etag, env-owned key,
 * reuse-without-consent, interrupted commit.
 *
 * No network by design: the STT mutation deliberately probes NOTHING (the
 * owner's shape-only-validation stance) — the stub fetch records and every
 * test asserts it stayed uncalled.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { after, beforeEach, describe, it, test, mock } from "node:test";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-stt-endpoint-"));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
process.env = { ...(originalEnv.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT } : {}), ...(originalEnv.NODE_OPTIONS ? { NODE_OPTIONS: originalEnv.NODE_OPTIONS } : {}), NODE_ENV: "test", HOME: scratch, LH_DATA_DIR: scratch, LH_AUTH_FILE: path.join(scratch, "auth.json"), LH_IGNORE_ENV_KEYS: "1" };

const route = await import("../app/api/stt/endpoint/route.ts");
const statusRoute = await import("../app/api/stt/status/route.ts");
const keys = await import("../src/server/keys.ts");
const { authEnvRecord } = await import("../src/core/auth-env.ts");
const { CUSTOM_STT } = await import("../src/core/auth-keys.ts");
const { CUSTOM_STT_BINDING } = await import("../src/core/custom-provider-auth.ts");
const { readCustomSttAuth } = await import("../src/store/auth.ts");
const { persistCustomSttAuth } = await import("../src/server/stt-auth.ts");
const { resolveSttProviderFor } = await import("../src/server/stt.ts");
const { AUTH_FILE, SETTINGS_FILE } = await import("../config.ts");
type CustomSttSettings = import("../src/core/stt.ts").CustomSttSettings;

/** Connect a fixture endpoint: persist the matching binding (+ optional file
 *  key, fileKeyBaseUrl-bound) and return the config for the settings record. */
function connectFixture(cs: Omit<CustomSttSettings, "credentialBindingId">, fileKey?: string): CustomSttSettings {
	const id = randomBytes(16).toString("hex");
	persistCustomSttAuth({ version: 1, id, baseUrl: cs.baseUrl!, authMode: cs.authMode ?? "keyless", ...(fileKey ? { fileKeyBaseUrl: cs.baseUrl! } : {}) }, fileKey);
	return { ...cs, credentialBindingId: id };
}
const seed = (custom?: CustomSttSettings, dictation: { language?: string; provider?: string } = {}) =>
	fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, dictation: { ...dictation, ...(custom ? { custom } : {}) } }));
const current = () => JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
const get = (inspect = false) => route.GET(new Request(`http://localhost/api/stt/endpoint${inspect ? "?authMode=apiKey" : ""}`));
function mutate(body: unknown, method = "POST", headers: Record<string, string> = {}) {
	return route.POST(new Request("http://localhost/api/stt/endpoint", { method, headers: { origin: "http://localhost", "content-type": "application/json", "if-match": get().headers.get("etag")!, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
}
const status = () => statusRoute.GET();

let requests: unknown[];
beforeEach(() => {
	mock.restoreAll();
	process.env.LH_IGNORE_ENV_KEYS = "1";
	delete process.env.LH_DESKTOP_SERVER; delete process.env.LH_DESKTOP_API_SECRET;
	fs.writeFileSync(AUTH_FILE, "{}");
	seed(connectFixture({ baseUrl: "http://old:8080", authMode: "keyless" }));
	requests = [];
	globalThis.fetch = (async (url: unknown, options?: RequestInit) => {
		requests.push({ url: String(url), authorization: new Headers(options?.headers).get("authorization") });
		return Response.json({});
	}) as typeof fetch;
});
after(() => { mock.restoreAll(); process.env = originalEnv; globalThis.fetch = originalFetch; fs.rmSync(scratch, { recursive: true, force: true }); });

// ─── the resolver (task 2.1: the search cases, mirrored) ─────────────────────
describe("resolveSttProviderFor (the auto decision: Deepgram first)", () => {
	const keyless: CustomSttSettings = { baseUrl: "http://localhost:8080", authMode: "keyless" };
	const keyed: CustomSttSettings = { baseUrl: "http://localhost:8080", authMode: "apiKey" };

	it("nothing configured: honestly unavailable, no default", () => {
		const out = resolveSttProviderFor(undefined, false, undefined, false);
		assert.equal(out.available, false);
		assert.equal(out.provider, null);
		assert.match(out.reason, /no dictation provider configured/i);
		assert.match(out.reason, /Deepgram/);
		assert.equal(out.missing, "deepgram-key", "the actionable step is the key row (task 4.4's deep-link kind)");
	});

	it("key only: Deepgram, auto", () => {
		const out = resolveSttProviderFor(undefined, true, undefined, false);
		assert.equal(out.available, true);
		assert.equal(out.provider, "deepgram");
		assert.match(out.reason, /auto/);
		assert.equal(out.missing, null);
	});

	it("endpoint only (keyless): custom, auto — a local llama.cpp server needs no key", () => {
		const out = resolveSttProviderFor(undefined, false, keyless, false);
		assert.equal(out.available, true);
		assert.equal(out.provider, "custom");
		assert.match(out.reason, /auto/);
		assert.equal(out.missing, null);
	});

	it("endpoint only with its bound key: custom, auto", () => {
		const out = resolveSttProviderFor(undefined, false, keyed, true);
		assert.equal(out.available, true);
		assert.equal(out.provider, "custom");
		assert.equal(out.missing, null);
	});

	it("both present, no pin: Deepgram first (owner decision — existing keyed users keep their behavior)", () => {
		const out = resolveSttProviderFor(undefined, true, keyless, false);
		assert.equal(out.available, true);
		assert.equal(out.provider, "deepgram");
		assert.match(out.reason, /auto/);
		assert.equal(out.missing, null);
	});

	it("the explicit deepgram pin wins when its key is present", () => {
		const out = resolveSttProviderFor("deepgram", true, keyless, false);
		assert.equal(out.available, true);
		assert.equal(out.provider, "deepgram");
		assert.match(out.reason, /chosen/);
		assert.equal(out.missing, null);
	});

	it("the explicit deepgram pin does NOT silently fall back to the endpoint", () => {
		const out = resolveSttProviderFor("deepgram", false, keyless, false);
		assert.equal(out.available, false);
		assert.equal(out.provider, null);
		assert.match(out.reason, /deepgram/);
		assert.match(out.reason, /API key is missing/);
		assert.match(out.reason, /DEEPGRAM_API_KEY/);
		assert.equal(out.missing, "deepgram-key");
	});

	it("the explicit custom pin wins when the endpoint is configured (keyless)", () => {
		const out = resolveSttProviderFor("custom", true, keyless, false);
		assert.equal(out.available, true);
		assert.equal(out.provider, "custom");
		assert.match(out.reason, /chosen/);
		assert.equal(out.missing, null);
	});

	it("the custom pin without an endpoint is honestly unavailable, naming where to configure it", () => {
		const out = resolveSttProviderFor("custom", true, undefined, false);
		assert.equal(out.available, false);
		assert.equal(out.provider, null);
		assert.match(out.reason, /no transcription endpoint is configured/);
		assert.equal(out.missing, "endpoint");
	});

	it("an apiKey endpoint without its bound key never runs — pinned or auto", () => {
		for (const pin of [undefined, "custom"] as const) {
			const out = resolveSttProviderFor(pin, false, keyed, false);
			assert.equal(out.available, false, String(pin));
			assert.equal(out.provider, null);
			assert.match(out.reason, /API key but none is bound to it/);
			assert.equal(out.missing, "endpoint-key");
		}
	});

	it("a baseUrl without an explicit authMode reads as keyless (clamp-never-reject on the stored record)", () => {
		assert.equal(resolveSttProviderFor(undefined, false, { baseUrl: "http://localhost:8080" }, false).provider, "custom");
	});
});

// ─── GET /api/stt/status (task 2.3) ─────────────────────────────────────────
describe("GET /api/stt/status — the honest availability signal", () => {
	it("nothing configured: unavailable with the setup hint, no key material anywhere", async () => {
		seed(undefined, { language: "pl" });
		const body = await (await status()).json();
		assert.deepEqual([body.available, body.provider, body.missing], [false, null, "deepgram-key"]);
		assert.match(body.reason, /no dictation provider configured/);
		assert.ok(!JSON.stringify(body).includes("Bearer"));
	});

	it("the missing kind distinguishes the unconfigured endpoint from its missing key", async () => {
		seed(undefined, { provider: "custom" });
		assert.equal((await (await status()).json()).missing, "endpoint", "no endpoint configured");
		seed(connectFixture({ baseUrl: "http://localhost:8080", authMode: "apiKey" }), { provider: "custom" });
		assert.equal((await (await status()).json()).missing, "endpoint-key", "the endpoint exists, its key does not");
	});

	it("keyless endpoint configured: custom is live (auto)", async () => {
		seed(connectFixture({ baseUrl: "http://localhost:8080", authMode: "keyless" }), { language: "pl" });
		const body = await (await status()).json();
		assert.deepEqual([body.available, body.provider], [true, "custom"]);
	});

	it("a Deepgram key beats the endpoint under auto (Deepgram first)", async () => {
		assert.equal(keys.saveKey("DEEPGRAM_API_KEY", "deepgram-fixture-key-0123456789").ok, true);
		seed(connectFixture({ baseUrl: "http://localhost:8080", authMode: "keyless" }));
		const body = await (await status()).json();
		assert.deepEqual([body.available, body.provider], [true, "deepgram"]);
		keys.deleteKey("DEEPGRAM_API_KEY");
	});

	it("pinned deepgram without its key stays unavailable even with a live endpoint", async () => {
		seed(connectFixture({ baseUrl: "http://localhost:8080", authMode: "keyless" }), { language: "pl", provider: "deepgram" });
		const body = await (await status()).json();
		assert.deepEqual([body.available, body.provider], [false, null]);
		assert.match(body.reason, /DEEPGRAM_API_KEY/);
	});

	it("pinned custom with a bound key is live; the reason names the pin", async () => {
		seed(connectFixture({ baseUrl: "http://localhost:8080", authMode: "apiKey" }, "fixture-bound-stt-key"), { provider: "custom" });
		const body = await (await status()).json();
		assert.deepEqual([body.available, body.provider], [true, "custom"]);
		assert.match(body.reason, /chosen/);
	});

	it("a nonce mismatch disables the endpoint — the interrupted-commit state, fail-closed", async () => {
		// The settings record holds the OLD nonce; auth.json holds a NEW pair
		// (exactly what an interrupted commit or a hand-edited file leaves).
		const stale = await connectFixture({ baseUrl: "http://localhost:8080", authMode: "apiKey" }, "leaked-key-material");
		seed({ ...stale, credentialBindingId: "f00d".repeat(8) }, { provider: "custom" });
		const body = await (await status()).json();
		assert.deepEqual([body.available, body.provider], [false, null]);
		assert.match(body.reason, /none is bound to it/);
		assert.ok(!JSON.stringify(body).includes("leaked-key-material"));
	});

	it("no response body ever carries key material", async () => {
		seed(connectFixture({ baseUrl: "http://localhost:8080", authMode: "apiKey" }, "fixture-secret-stt-key"));
		for (const res of [await status(), await get(), await get(true)]) {
			assert.ok(!(await res.text()).includes("fixture-secret-stt-key"));
		}
	});
});

// ─── the endpoint mutation pair (task 2.4: the chat crash cases, mirrored) ───
describe("GET/POST/DELETE /api/stt/endpoint", () => {
	test("keyless connect clears a stored key and the mutation never touches the network", async () => {
		seed(connectFixture({ baseUrl: "http://old:8080", authMode: "apiKey" }, "private-old"));
		assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "keyless" })).status, 200);
		assert.equal(requests.length, 0, "shape-only validation: no probe, ever");
		assert.equal(keys.keyValue(CUSTOM_STT.envVar), undefined);
		assert.equal(current().dictation.custom.baseUrl, "http://new:8080");
		assert.equal(current().dictation.custom.authMode, "keyless");
	});

	test("new keys have no arbitrary minimum; the exact key is stored, never echoed", async () => {
		assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "apiKey", key: " k " })).status, 200);
		assert.equal(keys.keyValue(CUSTOM_STT.envVar), "k");
		assert.ok(!(await get().text()).includes("Bearer"));
	});

	test("changing destination cannot silently reuse an existing credential", async () => {
		seed(connectFixture({ baseUrl: "http://old:8080", authMode: "apiKey" }, "private-old"));
		const payload = { baseUrl: "http://new:8080", authMode: "apiKey" };
		assert.equal((await mutate(payload)).status, 400);
		assert.equal(requests.length, 0);
		assert.equal((await mutate({ ...payload, reuseKey: true })).status, 200);
		assert.equal(keys.keyValue(CUSTOM_STT.envVar), "private-old", "the reuse consent re-binds the SAME key to the new URL");
		const binding = readCustomSttAuth().binding;
		assert.equal(binding?.baseUrl, "http://new:8080");
	});

	test("same target retains its effective key without re-consent", async () => {
		seed(connectFixture({ baseUrl: "http://old:8080", authMode: "apiKey" }, "retained"));
		assert.equal((await mutate({ baseUrl: "http://old:8080", authMode: "apiKey" })).status, 200);
		assert.equal(keys.keyValue(CUSTOM_STT.envVar), "retained");
	});

	test("same-URL unbound development key needs explicit reuse consent", async () => {
		seed(connectFixture({ baseUrl: "http://old:8080", authMode: "apiKey" }, "legacy-key"));
		const map = JSON.parse(fs.readFileSync(AUTH_FILE, "utf-8"));
		delete map[CUSTOM_STT_BINDING];
		fs.writeFileSync(AUTH_FILE, JSON.stringify(map));
		assert.equal((await get().json()).keyReuseRequired, true);
		assert.equal((await mutate({ baseUrl: "http://old:8080", authMode: "apiKey" })).status, 400);
		assert.equal((await mutate({ baseUrl: "http://old:8080", authMode: "apiKey", reuseKey: true })).status, 200);
		assert.equal(keys.keyValue(CUSTOM_STT.envVar), "legacy-key");
		assert.equal((await get().json()).keyReuseRequired, false);
	});

	test("environment ownership is shown; consent uses the environment key", async () => {
		process.env.LH_IGNORE_ENV_KEYS = "0";
		process.env[CUSTOM_STT.envVar] = "environment-secret";
		authEnvRecord().realEnv.add(CUSTOM_STT.envVar);
		try {
			assert.equal((await get(true).json()).keySource, "env");
			assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "apiKey", key: "shadowed" })).status, 400);
			assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "apiKey", reuseKey: true })).status, 200);
			assert.equal(keys.keyValue(CUSTOM_STT.envVar), "environment-secret");
			assert.ok(!(await get().text()).includes("environment-secret"));
			assert.ok(!JSON.stringify(await (await status()).json()).includes("environment-secret"));
			assert.equal((await mutate({ baseUrl: "http://other:8080", authMode: "keyless" })).status, 200);
		} finally { authEnvRecord().realEnv.delete(CUSTOM_STT.envVar); delete process.env[CUSTOM_STT.envVar]; }
	});

	test("stale saves return reload guidance without writing", async () => {
		const etag = get().headers.get("etag")!;
		seed(connectFixture({ baseUrl: "http://other:8080", authMode: "keyless" }));
		const before = current();
		for (const method of ["POST", "DELETE"]) {
			const res = await mutate({ baseUrl: "http://h:8080", authMode: "keyless" }, method, { "if-match": etag });
			assert.equal(res.status, 409);
			assert.match(await res.text(), /Reload/);
		}
		assert.deepEqual(current(), before);
	});

	test("interrupted commit: a settings-write failure restores the previous pair", async () => {
		seed(connectFixture({ baseUrl: "http://old:8080", authMode: "apiKey" }, "old-key"));
		const before = current();
		const rename = fs.renameSync;
		mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => { if (args[1] === SETTINGS_FILE) throw new Error("private-io-details"); return rename(...args); });
		const res = await mutate({ baseUrl: "http://new:8080", authMode: "apiKey", key: "new-key" });
		assert.equal(res.status, 500);
		assert.ok(!(await res.text()).includes("private-io-details"));
		assert.equal(keys.keyValue(CUSTOM_STT.envVar), "old-key");
		assert.deepEqual(current(), before, "rollback restored the entire old pair");
	});

	test("failed auth publication leaves both stores untouched", async () => {
		seed(connectFixture({ baseUrl: "http://old:8080", authMode: "apiKey" }, "old-key"));
		const before = current();
		const rename = fs.renameSync;
		mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => { if (args[1] === AUTH_FILE) throw new Error("private-io-details"); return rename(...args); });
		const res = await mutate({ baseUrl: "http://new:8080", authMode: "apiKey", key: "new-key" });
		assert.equal(res.status, 500);
		assert.ok(!(await res.text()).includes("private-io-details"));
		assert.deepEqual(current(), before);
		assert.equal(keys.keyValue(CUSTOM_STT.envVar), "old-key");
	});

	test("malformed private snapshots are never rewritten or used, unrelated bytes survive", async () => {
		for (const raw of ['{"CUSTOM_STT_API_KEY":"do-not-erase",', "[]", JSON.stringify({ OTHER_PROVIDER_KEY: "do-not-erase", [CUSTOM_STT_BINDING]: "not-json" })]) {
			fs.writeFileSync(AUTH_FILE, raw);
			assert.equal((await mutate({ baseUrl: "http://h:8080", authMode: "keyless" })).status, 500);
			assert.equal(fs.readFileSync(AUTH_FILE, "utf-8"), raw);
		}
	});

	test("generic key writes cannot bypass the atomic binding seam", async () => {
		const ordinary = await import("../app/api/keys/[id]/route.ts");
		const { authStore } = await import("../src/store/auth.ts");
		const before = fs.readFileSync(AUTH_FILE, "utf-8");
		for (const id of [CUSTOM_STT.envVar, CUSTOM_STT_BINDING]) {
			const context = { params: Promise.resolve({ id }) };
			assert.equal((await ordinary.PUT(new Request("http://localhost", { method: "PUT", body: JSON.stringify({ value: "bypass" }) }), context)).status, 404);
			assert.equal((await ordinary.DELETE(new Request("http://localhost", { method: "DELETE" }), context)).status, 404);
			assert.equal(keys.saveKey(id, "bypass").ok, false);
			assert.throws(() => keys.deleteKey(id));
			assert.throws(() => authStore.setAuthVar(id, "bypass"));
			assert.throws(() => authStore.deleteAuthVar(id));
		}
		assert.equal(fs.readFileSync(AUTH_FILE, "utf-8"), before);
		assert.ok(!keys.keyStatuses().some((row) => row.id === CUSTOM_STT_BINDING));
		assert.equal(process.env[CUSTOM_STT_BINDING], undefined);
	});

	test("GET /api/keys fully redacts the STT key while preserving other rows", async () => {
		const inventory = await import("../app/api/keys/route.ts");
		const rows = async () => (await (await inventory.GET()).json()).keys as import("../src/core/auth-keys.ts").AuthKeyStatus[];
		assert.equal(keys.saveKey("OPENAI_API_KEY", "ordinary-provider-key-abcd").ok, true);
		const ordinary = (await rows()).find((row) => row.id === "OPENAI_API_KEY")!;
		assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "apiKey", key: "synthetic-stt-secret" })).status, 200);
		const custom = (await rows()).find((row) => row.id === CUSTOM_STT.envVar)!;
		assert.equal(custom.masked, "••••");
		assert.equal(custom.present, true);
		assert.equal(custom.source, "file");
		assert.ok(!JSON.stringify(custom).includes("synthetic-stt-secret"));
		assert.deepEqual((await rows()).find((row) => row.id === "OPENAI_API_KEY"), ordinary);
		keys.deleteKey("OPENAI_API_KEY");
	});

	test("forbidden URL components are rejected naming the violated rule", async () => {
		for (const baseUrl of ["ftp://h", "https://user:pass@h", "http://h?q=secret", "http://h#x", "http://h?", "http://h#", "not a url", ""]) {
			const res = await mutate({ baseUrl, authMode: "keyless" });
			assert.equal(res.status, 400, baseUrl);
			assert.match(await res.text(), /Base URL must be http\(s\)/);
		}
		assert.equal(requests.length, 0);
	});

	test("disconnect removes the endpoint but preserves language and pin; a latent env key never resurrects it", async () => {
		seed(connectFixture({ baseUrl: "http://old:8080", authMode: "apiKey" }, "file-key"), { language: "pl", provider: "custom" });
		process.env.LH_IGNORE_ENV_KEYS = "0";
		process.env[CUSTOM_STT.envVar] = "latent-env-key";
		authEnvRecord().realEnv.add(CUSTOM_STT.envVar);
		try {
			assert.equal((await mutate(undefined, "DELETE")).status, 200);
			assert.deepEqual(current().dictation, { language: "pl", provider: "custom" }, "custom is gone; the user state survives");
			assert.equal((await (await status()).json()).available, false, "the env key does not resurrect a disconnected endpoint");
			// Reconnecting in apiKey mode needs EXPLICIT consent for the env
			// key — never silent re-authorization.
			assert.equal((await mutate({ baseUrl: "http://old:8080", authMode: "apiKey" })).status, 400);
			assert.equal((await mutate({ baseUrl: "http://old:8080", authMode: "apiKey", reuseKey: true })).status, 200);
			assert.equal((await (await status()).json()).available, true);
		} finally { authEnvRecord().realEnv.delete(CUSTOM_STT.envVar); delete process.env[CUSTOM_STT.envVar]; }
	});

	test("the endpoint write preserves the section's language, pin, and unrelated settings", async () => {
		const custom = connectFixture({ baseUrl: "http://old:8080", authMode: "keyless" });
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance: { theme: "catppuccin-mocha" }, dictation: { language: "pl", provider: "custom", custom } }));
		assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "keyless" })).status, 200);
		const record = current();
		assert.deepEqual(record.appearance, { theme: "catppuccin-mocha" });
		assert.equal(record.dictation.language, "pl");
		assert.equal(record.dictation.provider, "custom");
		assert.equal(record.dictation.custom.baseUrl, "http://new:8080");
		assert.notEqual(record.dictation.custom.credentialBindingId, custom.credentialBindingId, "a fresh nonce binds the new URL");
	});

	test("cross-origin/opaque/missing-origin, non-JSON and cross-site writes are refused", async () => {
		for (const origin of ["http://evil", "null", ""]) {
			assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "keyless" }, "POST", { origin })).status, 403);
		}
		assert.equal((await mutate({}, "POST", { "content-type": "text/plain" })).status, 415);
		assert.equal((await mutate({ baseUrl: "http://new:8080", authMode: "keyless" }, "POST", { "sec-fetch-site": "cross-site" })).status, 403);
		assert.equal(requests.length, 0);
	});

	test("standalone internal URL uses the addressed Host origin, never forwarded origins", async () => {
		const headers = { "content-type": "application/json", "if-match": get().headers.get("etag")!, host: "127.0.0.1:3317", origin: "http://127.0.0.1:3317" };
		assert.equal((await route.DELETE(new Request("http://localhost:3317/api/stt/endpoint", { method: "DELETE", headers }))).status, 200);
		assert.equal((await mutate({}, "DELETE", { "x-forwarded-host": "evil", origin: "http://evil" })).status, 403);
	});

	test("empty DELETE streams normalize; malformed JSON and empty POSTs are refused", async () => {
		const headers = { "content-type": "application/json", origin: "http://localhost", "if-match": get().headers.get("etag")! };
		const init: RequestInit & { duplex: "half" } = { method: "DELETE", headers, body: new ReadableStream({ start(controller) { controller.close(); } }), duplex: "half" };
		assert.equal((await route.DELETE(new Request("http://localhost/api/stt/endpoint", init))).status, 200);
		assert.equal((await route.DELETE(new Request("http://localhost/api/stt/endpoint", { method: "DELETE", headers: { ...headers, "if-match": get().headers.get("etag")! }, body: "{" }))).status, 400);
		assert.equal((await route.POST(new Request("http://localhost/api/stt/endpoint", { method: "POST", headers, body: "" }))).status, 400);
	});

	test("write size bounds are explicit", async () => {
		assert.equal((await mutate({ baseUrl: `http://h:8080/${"x".repeat(65536)}`, authMode: "keyless" })).status, 413);
		assert.equal((await mutate({ padding: "x".repeat(65536) }, "DELETE")).status, 413);
		assert.equal(requests.length, 0);
	});

	test("desktop capability remains mandatory in desktop mode", async () => {
		process.env.LH_DESKTOP_SERVER = "1";
		process.env.LH_DESKTOP_API_SECRET = "x".repeat(64);
		assert.equal((await mutate(undefined, "DELETE")).status, 403);
		assert.equal((await mutate(undefined, "DELETE", { origin: "null", "x-learnharness-desktop": "x".repeat(64) })).status, 200);
	});
});
