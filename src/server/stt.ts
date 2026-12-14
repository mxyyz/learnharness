/**
 * The dictation speech-to-text providers' server composition (custom STT
 * endpoint change, 2026-12-14): the live-provider resolution the status
 * route, the settings UI and the transcription proxy all read — mirroring
 * server/search.ts.
 *
 * Owner decisions baked in:
 *  - AUTO KEEPS DEEPGRAM FIRST (zero behavior change for existing keyed
 *    users): with no pin, Deepgram is live iff its key is present
 *    (auth store or env — env wins, keyed via server/keys.ts keyValue).
 *  - The custom endpoint is live iff it is CONFIGURED (a normalized base
 *    URL in dictation.custom); an apiKey-mode endpoint is live only with
 *    its bound key (the chat custom provider's binding contract,
 *    server/stt-auth.ts — a mismatch disables, never forwards).
 *  - An explicit pin does NOT silently fall back: provider pinned but
 *    unavailable = honestly unavailable (reason says so) — no guessing
 *    what the user meant.
 */

import { type CustomSttSettings, type SttProviderId, type SttStatus } from "../core/stt.ts";
import { customSttUsable } from "../core/settings.ts";
import { keyValue } from "./keys.ts";
import { effectiveSettings } from "./stores.ts";
import { customSttAuthState, customSttKeyAuthorized } from "./stt-auth.ts";

/** The one settings-location suffix every "what is missing" reason names —
 *  the same place the idle control deep-links to. */
const DICTATION_SETTINGS = "Settings → Providers → Dictation";

/** Resolve the dictation provider PURELY from the given inputs (testable),
 *  mirroring resolveSearchEngineFor: the explicit pin (if set) wins but must
 *  be available; absent pin → Deepgram first (auto), then the custom
 *  endpoint. Never throws, never falls back silently. */
export function resolveSttProviderFor(
	pin: SttProviderId | undefined,
	deepgramKeyPresent: boolean,
	customConfig: CustomSttSettings | undefined,
	customKeyPresent: boolean,
): SttStatus {
	const customConfigured = customSttUsable(customConfig);
	// An apiKey-mode endpoint is live only with its bound key; keyless
	// (the local llama.cpp default) needs no key at all.
	const customLive = customConfigured && (customConfig.authMode !== "apiKey" || customKeyPresent);
	if (pin === "deepgram") {
		if (!deepgramKeyPresent) {
			return { available: false, provider: null, missing: "deepgram-key", reason: `dictation provider is set to "deepgram" but its API key is missing — set the DEEPGRAM_API_KEY key in ${DICTATION_SETTINGS}` };
		}
		return { available: true, provider: "deepgram", reason: "dictation provider: deepgram (chosen)", missing: null };
	}
	if (pin === "custom") {
		if (!customConfigured) {
			return { available: false, provider: null, missing: "endpoint", reason: `dictation provider is set to "custom" but no transcription endpoint is configured — set one in ${DICTATION_SETTINGS}` };
		}
		if (!customLive) {
			return { available: false, provider: null, missing: "endpoint-key", reason: `custom transcription endpoint is configured for an API key but none is bound to it — add the key or switch to keyless in ${DICTATION_SETTINGS}` };
		}
		return { available: true, provider: "custom", reason: "dictation provider: custom (chosen)", missing: null };
	}
	// Auto: Deepgram first (existing users' behavior), then the custom endpoint.
	if (deepgramKeyPresent) return { available: true, provider: "deepgram", reason: "dictation provider: deepgram (auto)", missing: null };
	if (customLive) return { available: true, provider: "custom", reason: "dictation provider: custom (auto)", missing: null };
	if (customConfigured) {
		return { available: false, provider: null, missing: "endpoint-key", reason: `custom transcription endpoint is configured for an API key but none is bound to it — add the key or switch to keyless in ${DICTATION_SETTINGS}` };
	}
	return { available: false, provider: null, missing: "deepgram-key", reason: `no dictation provider configured — add a Deepgram API key or a custom transcription endpoint in ${DICTATION_SETTINGS}` };
}

/** The live dictation provider state (the honest availability signal): reads
 *  the settings record's pin + custom config and the key stores fresh each
 *  call, so a key or endpoint saved mid-session activates on the next check
 *  (no restart) — exactly like searchStatus. */
export function sttStatus(): SttStatus {
	const dictation = effectiveSettings().dictation;
	const custom = dictation.custom;
	const auth = customSttAuthState(custom?.authMode === "apiKey", custom);
	return resolveSttProviderFor(
		dictation.provider,
		keyValue("DEEPGRAM_API_KEY") !== undefined,
		custom,
		customSttKeyAuthorized(custom, auth),
	);
}
