/**
 * POST /api/stt/transcribe — the custom endpoint's batch leg (custom STT
 * endpoint change, 2026-12-14): the finished WAV (raw body) + `language`
 * query param, forwarded once as the OpenAI-transcriptions multipart request.
 * The optional key stays server-side; the proxy's /api origin gate covers
 * this route like every other. See src/server/stt-transcribe.ts.
 */
import { sttTranscribe } from "@/src/server";

export const dynamic = "force-dynamic";
export const POST = sttTranscribe;
