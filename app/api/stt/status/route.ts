/**
 * GET /api/stt/status — the dictation STT providers' status (custom STT
 * endpoint change, 2026-12-14): the honest availability signal the idle
 * dictation control renders before a run starts, mirroring /api/search.
 *
 * { available, provider, reason } — never a key, never a secret: `provider`
 * is the ACTIVE provider when live (auto with Deepgram first, or the explicit
 * pin), and `reason` is the one-line state explanation (missing Deepgram
 * key, unconfigured endpoint, or a pinned provider's missing piece). Reads
 * settings + keys fresh — a save mid-session activates on the next check.
 */

import { sttStatus } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(sttStatus());
}
