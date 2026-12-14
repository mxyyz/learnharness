/** The custom STT endpoint's batch transcription proxy (custom STT endpoint
 *  change, 2026-12-14): the renderer POSTs the run's finished WAV exactly
 *  once and this handler forwards it as the OpenAI-transcriptions multipart
 *  request to `<base>/v1/audio/transcriptions` — so the optional key never
 *  enters the renderer (the /api/stt/token discipline) and CORS never
 *  applies. The proxy's /api origin gate covers this route; the handler
 *  itself mirrors the token route (no secret ever in any response).
 *
 *  Contract (owner decision, 2026-12-14): the inbound body is the RAW WAV
 *  bytes; the language rides the `language` query param ("multi" and absent
 *  both mean auto-detect → the field is omitted upstream). The 12 MiB
 *  request bound (D6) is enforced by streaming the body with a byte counter —
 *  never buffered unbounded — with a content-length precheck when present.
 *
 *  `?test=1` (owner follow-up, same day) is the editor's explicit endpoint
 *  test: a short silent WAV rides the same proxy and forwards to the
 *  CONFIGURED endpoint regardless of the active provider pin, so the test
 *  exercises exactly what a real recording does — URL, key binding, and the
 *  endpoint's actual transcription route. */
import { STT_MAX_TRANSCRIBE_BYTES } from "../core/stt.ts";
import { isDictationLanguage } from "../core/dictation.ts";
import { customSttUsable } from "../core/settings.ts";
import { keyValue } from "./keys.ts";
import { effectiveSettings } from "./stores.ts";
import { customSttAuthState, customSttKeyAuthorized } from "./stt-auth.ts";
import { resolveSttProviderFor } from "./stt.ts";

const message = (text: string, status = 502) => Response.json({ message: text }, { status });

/** Stream the WAV into memory under the hard byte bound (D6). Returns the
 *  bytes, "too-large" past the bound, or null when the request has no body. */
async function readBoundedWav(request: Request): Promise<Uint8Array<ArrayBuffer> | "too-large" | null> {
	if (Number(request.headers.get("content-length")) > STT_MAX_TRANSCRIBE_BYTES) {
		await request.body?.cancel().catch(() => undefined);
		return "too-large";
	}
	const reader = request.body?.getReader();
	if (!reader) return null;
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > STT_MAX_TRANSCRIBE_BYTES) return "too-large";
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
	const out = new Uint8Array(bytes);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Upstream error details are echoed back bounded — but never the key: an
 *  endpoint that echoes its own Authorization header must not leak it. */
function scrub(detail: string, key: string | undefined): string {
	return key ? detail.split(key).join("…") : detail;
}

export async function sttTranscribe(request: Request): Promise<Response> {
	const dictation = effectiveSettings().dictation;
	const custom = dictation.custom;
	const auth = customSttAuthState(custom?.authMode === "apiKey", custom);
	// The editor's explicit test (owner follow-up, 2026-12-14) targets the
	// CONFIGURED custom endpoint regardless of the active pin — the pin's
	// resolution is exactly what a test must not depend on.
	const test = new URL(request.url).searchParams.get("test") === "1";
	const status = resolveSttProviderFor(
		dictation.provider,
		keyValue("DEEPGRAM_API_KEY") !== undefined,
		custom,
		customSttKeyAuthorized(custom, auth),
	);
	// Honest one-line reason, never a silent fallback to Deepgram: the batch
	// path exists only for the custom provider.
	if (test) {
		if (!custom?.baseUrl) {
			await request.body?.cancel().catch(() => undefined);
			return message("No dictation endpoint is configured to test — connect one first.", 503);
		}
	} else if (status.provider !== "custom" || !customSttUsable(custom) || !custom.baseUrl) {
		await request.body?.cancel().catch(() => undefined);
		return message(status.reason, 503);
	}
	const requested = new URL(request.url).searchParams.get("language");
	if (requested !== null && !isDictationLanguage(requested)) return message(`Unsupported dictation language "${requested}"`, 400);
	// Pass-through: the multilingual preference means auto-detect → omit.
	const language = requested === null || requested === "multi" ? undefined : requested;
	const wav = await readBoundedWav(request);
	if (wav === "too-large") {
		return message(`The dictation recording exceeds the ${Math.round(STT_MAX_TRANSCRIBE_BYTES / 1024 / 1024)} MiB upload bound — record a shorter run.`, 413);
	}
	if (!wav || wav.byteLength < 44 || wav[0] !== 0x52 || wav[1] !== 0x49 || wav[2] !== 0x46 || wav[3] !== 0x46 || wav[8] !== 0x57 || wav[9] !== 0x41 || wav[10] !== 0x56 || wav[11] !== 0x45) {
		return message("Expected a WAV (RIFF/WAVE) upload.", 400);
	}
	// The bound key forwards only when the binding matches this URL + mode
	// (stt-auth.ts); keyless local servers get no Authorization at all.
	const bound = customSttKeyAuthorized(custom, auth);
	const form = new FormData();
	form.append("file", new Blob([wav], { type: "audio/wav" }), "dictation.wav");
	form.append("response_format", "json");
	if (language) form.append("language", language);
	try {
		const res = await fetch(`${custom.baseUrl}/v1/audio/transcriptions`, {
			method: "POST",
			headers: bound && auth.key ? { Authorization: `Bearer ${auth.key}` } : {},
			body: form,
			redirect: "manual",
			signal: request.signal,
		});
		if (!res.ok) {
			if (res.status === 401 || res.status === 403) {
				return message(bound
					? `The transcription endpoint rejected the key (${res.status}) — check the key in Settings → Providers → Dictation.`
					: `The transcription endpoint requires an API key (${res.status}) — switch the Dictation endpoint to API-key mode in Settings → Providers → Dictation.`, 502);
			}
			return message(`The transcription endpoint failed (${res.status}): ${scrub(await res.text(), auth.key).slice(0, 200)}`, 502);
		}
		const data = (await res.json().catch(() => null)) as { text?: unknown } | null;
		if (!data || typeof data.text !== "string") return message("The transcription endpoint returned no transcript text.", 502);
		return Response.json({ text: data.text });
	} catch (error) {
		if (request.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
			return message("The transcription request was canceled.", 502);
		}
		return message("The transcription endpoint is unreachable.", 502);
	}
}
