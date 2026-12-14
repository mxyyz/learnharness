/**
 * The dictation STT providers (custom STT endpoint change, 2026-12-14):
 * the port's provider table + guards + configured-check + run bounds.
 * PURE — this file owns no fs; the resolver cases join here with
 * src/server/stt.ts (group 2), whose inputs are injected the same way
 * search's are (tests/search.test.ts).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STT_MAX_RUN_MS, STT_MAX_TRANSCRIBE_BYTES, STT_PROVIDERS, isSttProviderId, type CustomSttSettings, type SttProviderId } from "../src/core/stt.ts";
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
