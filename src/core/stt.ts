/**
 * The dictation speech-to-text port (custom STT endpoint change, 2026-12-14).
 *
 * Dictation STT is pluggable behind ONE seam, mirroring the search port
 * (core/search.ts): the settings record names a preferred provider
 * (dictation.provider — optional), the custom endpoint's NON-SECRET config
 * lives in the settings record (dictation.custom), and keys live server-side
 * only (auth store / environment, bound to the endpoint URL + auth mode —
 * core/custom-provider-auth.ts).
 *
 * Owner decisions baked here:
 *  - AUTO KEEPS DEEPGRAM FIRST (zero behavior change for existing keyed
 *    users): with no pin, Deepgram is live iff its key is present; the
 *    custom endpoint is the local/keyless alternative. dictation.provider
 *    is only an explicit preference.
 *  - The custom endpoint is live iff it is CONFIGURED (a base URL) —
 *    keyless local transcription servers (llama.cpp llama-server and any
 *    other OpenAI-transcriptions-compatible server) need no key at all.
 *  - Nothing silently falls back: a pinned provider that is unavailable is
 *    reported honestly (the reason says so), never swapped.
 *
 * Pure types, the provider table + guards only (browser-safe, no node
 * imports): the live resolution is server-side (src/server/stt.ts, where
 * keys are visible); the renderer reads the resolved status from
 * GET /api/stt/status.
 */

/** Dictation speech-to-text providers. The array order is the AUTO
 * preference — Deepgram first, so existing keyed users keep their behavior
 * when both providers are configured. Keep ids stable: the settings record
 * pins them. */
export const STT_PROVIDERS = [
	{ id: "deepgram", label: "Deepgram", envVar: "DEEPGRAM_API_KEY" },
	{ id: "custom", label: "Custom endpoint", envVar: "CUSTOM_STT_API_KEY" },
] as const;

export type SttProviderId = (typeof STT_PROVIDERS)[number]["id"];

/** The read/write guards' membership check (settings record + PUT body). */
export function isSttProviderId(value: unknown): value is SttProviderId {
	return STT_PROVIDERS.some((provider) => provider.id === value);
}

/** The custom STT endpoint's stored config (the dictation.custom settings
 * subsection) — NON-SECRET, like the chat custom provider's record. The
 * optional API key lives in the auth store, bound to this URL + auth mode
 * via the binding contract (core/custom-provider-auth.ts); it is written
 * only by the endpoint mutation route, never the settings PUT. */
export interface CustomSttSettings {
	/** Server-owned random authorization nonce; never a credential hash. */
	credentialBindingId?: string;
	/** Explicit authentication intent; never inferred from a saved key. */
	authMode?: "keyless" | "apiKey";
	/** Normalized base URL (see normalizeBaseUrl). Empty/absent = not
	 *  configured. The app constructs the full transcription path
	 *  (/v1/audio/transcriptions) — never append /v1 to the stored value. */
	baseUrl?: string;
}

/** Why dictation is (un)available — the honest status the idle control and
 *  the settings row explain from. `provider` is the ACTIVE provider when
 *  live. Mirrors SearchStatus. */
export interface SttStatus {
	available: boolean;
	/** The active provider (null when unavailable). */
	provider: SttProviderId | null;
	/** The one-line reason for the state (status text for the UI). */
	reason: string;
}

/** One custom-provider dictation run's bounds (owner decision, 2026-12-14):
 *  the worklet emits linear16 16 kHz mono PCM (≈32 KB/s), so a five-minute
 *  run is a ≈9.6 MB WAV; the 12 MiB upload bound leaves multipart headroom
 *  above that and stays far under the proxy's 26 MiB body buffer. */
export const STT_MAX_RUN_MS = 5 * 60 * 1000;
export const STT_MAX_TRANSCRIBE_BYTES = 12 * 1024 * 1024;
