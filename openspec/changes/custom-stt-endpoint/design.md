# Design

## Context

Dictation today is one engine (`components/dictation.tsx`, `useDictation`): an AudioWorklet (`public/worklets/pcm-capture.js`) converts mic audio to linear16 16 kHz mono Int16 frames (2048 samples ≈ 128 ms, transferred) plus per-quantum RMS levels; the renderer streams frames over a WebSocket directly to Deepgram with a token minted by `GET /api/stt/token` (key stays in auth.json, env wins); finals buffer during the run and flush once at stop (owner's deferred-transcript decision); the meter is the only live feedback. The engine also owns: one window-wide recording owner, optimistic meter from the click, queue-don't-drop pre-connection frames, reconnect-once, a 3 s close safety net, finish()-before-submit waiters, and Esc-cancel discard semantics.

Two in-repo precedents shape this change:

- **Search providers** (`src/core/search.ts` + `src/server/search.ts`): an engine table, "live iff key present", an optional settings pin, a pure resolver returning an honest reason, adapters composed fresh per call. Owner decisions there: no default engine, no silent fallback.
- **Chat custom endpoint** (`docs/custom-providers.md`, `src/server/custom-provider*.ts`, `src/core/custom-provider-auth.ts`): user-supplied base URL in settings (non-secret), key in auth.json bound to URL+mode via a binding record, strict URL validation (http/https; no embedded credentials, query strings, fragments, redirects; private networks allowed), keyless for local servers, crash-consistency between the two stores (disable rather than send a key to a mismatched URL).

llama.cpp's `llama-server` exposes an OpenAI-compatible `POST /v1/audio/transcriptions` (merged 2026-04, PR #21863 + reasoning-exclusion fix #21905): multipart form (`file`, `response_format=json`, optional `language`, `model`, `prompt`), JSON response carrying a `text` field. It requires an audio-capable model loaded (Qwen3-ASR, Voxtral, Ultravox, gemma-4 audio, ...); `model` is ignored in single-model mode. Its realtime `/v1/realtime?intent=transcription` WebSocket is explicitly deferred to a future change (owner decision during exploration).

See proposal.md for motivation and scope.

## Goals / Non-Goals

**Goals:**
- Custom STT endpoint with the smallest possible diff: reuse the worklet, the destination registry, the deferred-transcript path, and the settings/keys infrastructure.
- Zero behavior change for existing Deepgram users (auto mode keeps Deepgram).
- Server-side key custody identical in discipline to the existing STT token route.
- Honest provider status before a run starts (today the renderer only learns keylessness from the token route's 503 at click time).

**Non-Goals:**
- No streaming transport for the custom provider (batch only; realtime deferred).
- No transport abstraction refactoring of the Deepgram engine beyond the provider branch — generalize only when the realtime leg lands.
- No AUTOMATIC pings/probes of the endpoint at save or connect time (shape-only validation, matching the auth-key catalog's owner stance). A user-initiated test is different: see D7.
- No cost meter entries for custom dictation (prices unknown, same as the chat custom endpoint).

## Decisions

### D1: Batch POST proxied through the app server
`POST /api/stt/transcribe` receives the WAV from the renderer and forwards the multipart request to `<base>/v1/audio/transcriptions` with `response_format=json`, optional `Authorization: Bearer <key>`, and the pass-through `language` field. Rationale: the optional key never enters the renderer (matches `/api/stt/token`'s "renderer never holds the real key" header), works uniformly for local keyless and remote keyed endpoints, and sidesteps CORS entirely. Cost: the audio crosses the app server once — 16 kHz mono PCM is ≈32 KB/s, so a two-minute run is ≈3.8 MB; negligible locally.
Alternatives rejected: direct renderer→endpoint POST (breaks key custody for keyed remotes; llama-server's permissive default CORS made it tempting but it violates the BYOK discipline); a WebSocket relay for realtime (out of scope this change).

### D2: Provider branch inside `useDictation`, not a transport interface
`useDictation` resolves the provider before start (fetched status, cached like the language preference). Deepgram path: existing code verbatim. Custom path: same mic acquisition, same worklet, same phases; frames append to a run-local buffer instead of a socket; at stop, wrap frames in a 44-byte RIFF/WAVE header (PCM16, 16 kHz, mono) in the renderer, POST via `AbortController` to `/api/stt/transcribe`, parse `.text` from the JSON response into the existing finals buffer, then run the existing `cleanup()`/flush/waiter machinery. Reconnect logic, warm token minting, `CloseStream`, and the 3 s safety net remain Deepgram-only (the batch path's own bound is the fetch timeout). Rationale: the deferred-transcript UX already hides streaming-vs-batch from the user, so the batch path needs no new UX concepts; a generalized `Transport` interface is speculative until the realtime leg exists.

### D3: Server-side resolver mirroring search; status via `GET /api/stt/status`
New `src/server/stt.ts`: a pure `resolveSttProviderFor(pin, deepgramKeyPresent, customConfig, customKeyPresent)` returning `{ provider, reason }` (the same honest-reason contract as `resolveSearchEngineFor`), plus a live `sttStatus()` reading settings + keys fresh. A tiny `GET /api/stt/status` route returns `{ provider, reason }` so the idle control renders the accurate prerequisite (and the keyless deep-link becomes provider-aware: Deepgram-key-missing links the key row; endpoint-unconfigured links the Dictation endpoint editor). The endpoint editor's own state (config + key meta + etag) comes from `GET /api/stt/endpoint`, mirroring the chat `GET /api/custom-provider` (see D4). Settings changes take effect on the next read — no restart, matching search.
Alternative rejected: extending `/api/settings` with resolved status (couples unrelated reads; the settings record stays raw).

### D4: Settings and credential shape
The settings record's `dictation` section grows to `{ language?, provider?, custom?: { baseUrl, authMode, credentialBindingId? } }`; `provider` absent = auto (Deepgram default). `authMode` is `keyless | api-key`. **Write path (owner decision, 2026-12-14):** `language` and `provider` ride the existing whole-section `PUT /api/settings/dictation` — every renderer writer composes the complete `{language, provider}` section from held state (the search-engine row's pattern), because the section is replace-whole. `custom` is written ONLY by a dedicated `POST /api/stt/endpoint` mutation mirroring the chat endpoint's (`GET /api/custom-provider` → `POST /api/custom-provider` discipline): etag/if-match over a private snapshot, URL validation naming the violated rule, re-consent on URL change, env-owns-key rules, and an atomic two-store commit with rollback — so a language-only PUT can never wipe the endpoint and secrets never transit the settings route. The settings PUT's parser drops `custom` from bodies; the route preserves the stored `custom` untouched. The editor reads its state (baseUrl, authMode, keyPresent, keySource, keyReuseRequired, etag) from `GET /api/stt/endpoint`, mirroring the chat GET; no key material ever appears.
The optional key rides a reserved auth.json/env var (`CUSTOM_STT_API_KEY`), stored and validated exactly like `CUSTOM_OPENAI_API_KEY` — server-side, env wins, bound to the canonical URL+mode via the existing binding contract (`src/core/custom-provider-auth.ts`), with the same crash rule (a mismatch between stores disables the provider rather than sending the key to a different URL). URL validation reuses the chat custom provider's rules verbatim (http/https; reject embedded credentials, query, fragment; private networks allowed; no `/v1` appended — the app constructs the full path).
Alternatives rejected: a curated key row in the Dictation group (simpler, but unbinds the key from the URL — the chat provider deliberately binds them); carrying `custom` + a transient key through the settings PUT (one route, but every renderer writer would have to echo the endpoint config, a stale writer could silently wipe it, and the two-store commit would lack the chat mutation's etag/consent machinery).

### D5: WAV packaging in the renderer
The worklet already emits exactly the needed payload; the renderer concatenates the run's Int16 frames and prepends a minimal WAV header at stop. Rationale: OpenAI-compat transcriptions expect a `file` with a container format; WAV adds a constant 44 bytes and no encoding dependency (no opus/webm encoder in the worklet path). The header construction is pure and unit-testable.

### D6: Bounds
Run buffer and upload are capped: a duration bound on the buffered run and a request-size bound on the proxy route (refuse with an honest error). Owner-picked values (2026-12-14): **5 minutes** for the buffered run and **12 MiB** for the proxy request size.
**Renderer semantics (owner decision, 2026-12-14 — supersedes the original "stop accepting audio" wording):** the 5-minute bound ROLLS batches — the completed 5-minute batch is transcribed while recording continues into the next one, and stop transcribes the final partial batch. The user is never told to stop; a long run simply delivers in order. The transcript joins batch-by-batch in speech order (each POST waits for every earlier one), and a failed batch ends the run honestly — earlier delivered batches still flush, the error explains the lost one. The proxy route's 12 MiB cap stays as the per-request guard (the 5-minute WAV ~9.6 MB sits under it).

### D7: The explicit endpoint test (owner follow-up, 2026-12-14)
Configured ≠ reachable, and the owner hit exactly that: the first real recording surfaced a 404 the config-time status could never see. **Decision:** the editor gains an explicit "Test" button that sends a quarter-second of silence through the SAME transcription proxy the real run uses (`?test=1`), targeting the CONFIGURED endpoint regardless of the active provider pin — so the outcome is the recording path's own truth (URL, key binding, and the endpoint's actual transcription route), not a shape-only guess. The outcome renders inline verbatim (success, or the endpoint's own error, e.g. the 404). The test is user-initiated only — Connect never auto-tests; nothing is stored. The test runs the SAVED endpoint: draft edits disable it with a one-line explanation until saved. The provider menu's marks are relabeled "configured"/"not configured" — they only reflect what is stored, never reachability.

## Risks / Trade-offs

- [llama.cpp response shape drift] → The adapter reads `text` from any JSON object the endpoint returns (the wire has carried an event envelope `{type, text, usage}` and may change; PR #21905 already changed it once). Implementation verifies against the current release; the parser stays field-targeted, not shape-targeted.
- [Audio models emit preamble/leading commentary] → #21905 excludes reasoning from the transcription response; verify with a real model at implementation. If a loaded model still prefixes output, options are a fixed `prompt` form field (supported by the endpoint) — decide with evidence, not now.
- [Long-audio model behavior (looping on long inputs)] → llama.cpp chunks long audio itself but some models degrade; the duration bound (D6) is the user-facing guard. Document that very long utterances should be split by stopping between sentences.
- [Transcription latency lands after stop] → Inherent to batch: the user waits for local inference after clicking Stop before text appears. The deferred-transcript UX already sets this expectation (Deepgram also had a flush wait). The stop pill shows the existing "stopping" spinner during the POST.
- [Next.js request-size limits on the proxy route] → Bound explicitly (D6) and stream the body; validate against the desktop build's server, not just dev.
- [Two stores (settings + auth) for endpoint state] → Inherit the chat custom provider's proven crash rules verbatim; do not invent a second mechanism.

## Migration Plan

Purely additive: no existing settings keys change meaning; no keyless Deepgram behavior changes (auto keeps Deepgram). Rollout is a normal app update; rollback is reverting the version — the `dictation.custom` settings and `CUSTOM_STT_API_KEY` rows simply sit unread, matching how the auth store preserves unknown vars.

## Open Questions

All resolved at implementation time (owner decisions, 2026-12-14):

- Duration bound and request-size cap: **5 minutes** buffered run (~9.6 MB WAV) and **12 MiB** request-size cap on the proxy route (multipart headroom above the 5-minute WAV, far under the 26 MiB proxy body buffer).
- The Dictation endpoint editor: a **slim purpose-built inline editor** in the Providers → Dictation group, reusing the chat custom provider's validation rules and key re-consent semantics verbatim; the heavyweight `CustomEndpointEditor` (models/overrides machinery) stays untouched.
- The provider status row lives only in the Providers → Dictation group, per the approved task list (the Agent section keeps the search-engine pin only).
- The `prompt` form field: send nothing initially; revisit only if a real model demonstrably prefixes commentary.
- The status route carries a machine-readable `missing` kind (`"deepgram-key" | "endpoint" | "endpoint-key" | null`) alongside the human reason, so the idle control deep-links the right prerequisite without pattern-matching prose (owner decision, 2026-12-14).
- Past the 5-minute bound, batches ROLL (owner decision, 2026-12-14): finish the current 5-minute batch, transcribe it while recording continues into the next one; the final partial batch is transcribed on stop — not "stop accepting audio" (see D6).
- The endpoint test (owner follow-up, 2026-12-14): an explicit editor-only "Test" button sends a quarter-second silent WAV through the transcription proxy with `?test=1` (pin-independent), reporting the outcome inline; Connect never auto-tests; draft edits disable the test until saved (see D7). The menu marks read "configured", not "connected".
