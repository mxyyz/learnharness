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
	/** The machine-readable missing prerequisite behind the reason
	 *  (task 4.4): the idle control deep-links by kind — "deepgram-key" →
	 *  the Deepgram key row, "endpoint"/"endpoint-key" → the Dictation
	 *  endpoint editor. null = nothing actionable missing. */
	missing: SttMissingKind | null;
}

/** The actionable missing piece kinds (never key material, never prose). */
export type SttMissingKind = "deepgram-key" | "endpoint" | "endpoint-key";

/** Wrap 16-bit little-endian mono PCM frames (the worklet's linear16 output,
 *  transferred zero-copy) in the minimal 44-byte RIFF/WAVE header — one
 *  dictation transcription batch, ready for POST /api/stt/transcribe.
 *  Pure (task 4.2). Frame byte order is preserved as captured — the same
 *  bytes the Deepgram socket path sends raw — so the header is the only
 *  transformation. An empty batch is a valid header-only WAV. */
export function wrapWavPcm16(frames: readonly Int16Array[], sampleRate = 16000): Uint8Array<ArrayBuffer> {
	let samples = 0;
	for (const frame of frames) samples += frame.length;
	const dataBytes = samples * 2;
	const out = new Uint8Array(44 + dataBytes);
	const view = new DataView(out.buffer);
	out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
	view.setUint32(4, 36 + dataBytes, true); // riff size past this field
	out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
	out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
	view.setUint32(16, 16, true); // fmt chunk length
	view.setUint16(20, 1, true); // format: PCM
	view.setUint16(22, 1, true); // channels: mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true); // byte rate: 16-bit mono
	view.setUint16(32, 2, true); // block align
	view.setUint16(34, 16, true); // bits per sample
	out.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
	view.setUint32(40, dataBytes, true);
	let offset = 44;
	for (const frame of frames) {
		out.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength), offset);
		offset += frame.byteLength;
	}
	return out;
}

/** One custom-provider dictation run's bounds (owner decision, 2026-12-14):
 *  the worklet emits linear16 16 kHz mono PCM (≈32 KB/s), so a five-minute
 *  run is a ≈9.6 MB WAV; the 12 MiB upload bound leaves multipart headroom
 *  above that and stays far under the proxy's 26 MiB body buffer. */
export const STT_MAX_RUN_MS = 5 * 60 * 1000;
export const STT_MAX_TRANSCRIBE_BYTES = 12 * 1024 * 1024;
