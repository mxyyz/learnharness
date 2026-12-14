/**
 * The dictation STT providers (custom STT endpoint change, 2026-12-14):
 * the port's provider table + guards + configured-check + run bounds.
 * PURE — this file owns no fs; the resolver cases join here with
 * src/server/stt.ts (group 2), whose inputs are injected the same way
 * search's are (tests/search.test.ts).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STT_MAX_RUN_MS, STT_MAX_TRANSCRIBE_BYTES, STT_PROVIDERS, isSttProviderId, wrapWavPcm16, type CustomSttSettings, type SttProviderId } from "../src/core/stt.ts";
import { customSttUsable } from "../src/core/settings.ts";
import { customSttBindingMatches, type CustomAuthBinding } from "../src/core/custom-provider-auth.ts";

describe("STT_PROVIDERS (the provider table)", () => {
	it("enumerates deepgram and custom in auto-preference order — Deepgram first keeps existing users' behavior", () => {
		assert.deepEqual(STT_PROVIDERS.map((provider) => provider.id), ["deepgram", "custom"]);
		assert.deepEqual(STT_PROVIDERS.map((provider) => provider.label), ["Deepgram", "Custom endpoint"]);
		assert.equal(STT_PROVIDERS[0]?.envVar, "DEEPGRAM_API_KEY");
		assert.equal(STT_PROVIDERS[1]?.envVar, "CUSTOM_STT_API_KEY");
	});

	it("the guard accepts every table id and rejects everything else", () => {
		for (const { id } of STT_PROVIDERS) {
			assert.equal(isSttProviderId(id), true, id);
			const pin: SttProviderId = id; // type-level: table ids ARE pin values
			assert.ok(pin);
		}
		for (const junk of ["Deepgram", "CUSTOM", "custom-endpoint", "whisper", "", null, undefined, 3, {}, []]) {
			assert.equal(isSttProviderId(junk), false, String(junk));
		}
	});
});

describe("customSttUsable — configured iff a base URL exists", () => {
	it("absent, blank or invalid URL means not configured", () => {
		assert.equal(customSttUsable(undefined), false);
		assert.equal(customSttUsable({}), false);
		assert.equal(customSttUsable({ authMode: "keyless" }), false);
		assert.equal(customSttUsable({ baseUrl: "", authMode: "apiKey" }), false);
	});

	it("a base URL means configured — key presence is deliberately excluded (keyless local servers)", () => {
		assert.equal(customSttUsable({ baseUrl: "http://localhost:8080", authMode: "keyless" }), true);
		assert.equal(customSttUsable({ baseUrl: "http://localhost:8080", authMode: "apiKey" }), true);
	});
});

describe("run bounds (owner decision, 2026-12-14)", () => {
	it("five-minute runs, 12 MiB uploads — the bound's WAV fits the upload cap with multipart headroom", () => {
		assert.equal(STT_MAX_RUN_MS, 5 * 60 * 1000);
		assert.equal(STT_MAX_TRANSCRIBE_BYTES, 12 * 1024 * 1024);
		// The worklet emits linear16 16 kHz mono PCM (2 bytes/sample): the
		// duration bound's WAV must stay under the request-size bound.
		const wavBytesAtBound = 44 + (STT_MAX_RUN_MS / 1000) * 16000 * 2;
		assert.ok(wavBytesAtBound < STT_MAX_TRANSCRIBE_BYTES, `${wavBytesAtBound} >= ${STT_MAX_TRANSCRIBE_BYTES}`);
	});
});

describe("wrapWavPcm16 — the batch WAV wrapper (task 4.2)", () => {
	it("builds a 44-byte RIFF/PCM16/16 kHz/mono header around concatenated frames", () => {
		const a = new Int16Array(3); a[0] = 1; a[1] = -2; a[2] = 3;
		const b = new Int16Array(2); b[0] = -4; b[1] = 5;
		const wav = wrapWavPcm16([a, b]);
		const view = new DataView(wav.buffer);
		const tag = (start: number) => String.fromCharCode(...wav.slice(start, start + 4));
		assert.equal(tag(0), "RIFF");
		assert.equal(tag(8), "WAVE");
		assert.equal(tag(12), "fmt ");
		assert.equal(tag(36), "data");
		assert.equal(view.getUint32(4, true), 36 + 10, "riff size past the size field");
		assert.equal(view.getUint32(16, true), 16, "fmt chunk length");
		assert.equal(view.getUint16(20, true), 1, "format: PCM");
		assert.equal(view.getUint16(22, true), 1, "channels: mono");
		assert.equal(view.getUint32(24, true), 16000);
		assert.equal(view.getUint32(28, true), 32000, "byte rate: 16-bit mono");
		assert.equal(view.getUint16(32, true), 2, "block align");
		assert.equal(view.getUint16(34, true), 16, "bits per sample");
		assert.equal(view.getUint32(40, true), 10, "data chunk: 5 samples × 2 bytes");
		assert.equal(wav.byteLength, 44 + 10);
		// The payload carries the frames' own bytes, in order.
		assert.deepEqual(Array.from(new Int16Array(wav.buffer, 44)), [1, -2, 3, -4, 5]);
	});

	it("an empty batch is a valid header-only WAV; subarray frames copy by bytes, not elements", () => {
		const wav = wrapWavPcm16([], 44100);
		assert.equal(wav.byteLength, 44);
		assert.equal(new DataView(wav.buffer).getUint32(24, true), 44100, "sampleRate is a parameter");
		assert.equal(new DataView(wav.buffer).getUint32(40, true), 0);
		const base = new Int16Array(4); base.set([9, 8, 7, 6]);
		const partial = wrapWavPcm16([base.subarray(1, 3)]);
		assert.equal(partial.byteLength, 44 + 4);
		assert.deepEqual(Array.from(new Int16Array(partial.buffer, 44)), [8, 7]);
	});

	it("a full five-minute batch of worklet frames stays under the 12 MiB upload bound", () => {
		const frames = Array.from({ length: Math.ceil(STT_MAX_RUN_MS / 128) }, () => new Int16Array(2048));
		const wav = wrapWavPcm16(frames);
		assert.equal(wav.byteLength, 44 + frames.length * 2048 * 2);
		assert.ok(wav.byteLength < STT_MAX_TRANSCRIBE_BYTES, `${wav.byteLength} ≥ ${STT_MAX_TRANSCRIBE_BYTES}`);
	});
});

describe("customSttBindingMatches — the fail-closed binding law (chat's crash cases, mirrored)", () => {
	const nonce = "a1b2c3d4".repeat(4);
	const config: CustomSttSettings = { baseUrl: "http://localhost:8080", authMode: "apiKey", credentialBindingId: nonce };
	const bound = (over: Partial<CustomAuthBinding> = {}): CustomAuthBinding =>
		({ version: 1, id: nonce, baseUrl: "http://localhost:8080", authMode: "apiKey", ...over });

	it("claims the key only when nonce, URL and auth mode ALL agree", () => {
		assert.equal(customSttBindingMatches(config, bound()), true);
		assert.equal(customSttBindingMatches({ ...config, authMode: "keyless" }, bound()), false, "mode mismatch");
		assert.equal(customSttBindingMatches(config, bound({ baseUrl: "http://elsewhere:8080" })), false, "URL mismatch — the key never forwards to a different URL");
		assert.equal(customSttBindingMatches(config, bound({ authMode: "keyless" })), false, "binding mode mismatch");
	});

	it("a nonce mismatch disables (the interrupted-commit/cross-restart law): no half-published pair ever runs", () => {
		// The interrupted commit leaves a NEW binding in auth.json while the
		// settings record still holds the OLD nonce — that state must resolve
		// disabled, never authorized.
		assert.equal(customSttBindingMatches(config, bound({ id: "f00d".repeat(8) })), false);
	});

	it("disabled tombstones, absent pieces and unbound records never authorize", () => {
		assert.equal(customSttBindingMatches(config, bound({ authMode: "disabled" })), false, "the disconnect tombstone");
		assert.equal(customSttBindingMatches(config, undefined), false, "no binding record at all (unbound development state)");
		assert.equal(customSttBindingMatches(undefined, bound()), false, "no endpoint configured");
		assert.equal(customSttBindingMatches({ baseUrl: "http://localhost:8080", authMode: "apiKey" }, bound()), false, "config without a nonce never matches");
		assert.equal(customSttBindingMatches({ authMode: "apiKey", credentialBindingId: nonce }, bound()), false, "config without a base URL never matches");
	});
});
