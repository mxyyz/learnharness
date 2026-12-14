/** The dictation custom STT endpoint (custom STT endpoint change, 2026-12-14):
 * connect, disconnect — the chat custom-provider discipline mirrored for
 * transcription (no discovery probe; shape-only validation at save). All
 * host boundaries and mutations live behind the server barrel. */
import { sttEndpointGet, sttEndpointMutation } from "@/src/server";

export const dynamic = "force-dynamic";
export const GET = sttEndpointGet;
export const POST = sttEndpointMutation;
export const DELETE = sttEndpointMutation;
