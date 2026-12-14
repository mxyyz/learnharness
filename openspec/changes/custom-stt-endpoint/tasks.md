# Tasks

## 1. Core provider port and settings shapes

- [x] 1.1 Add the dictation STT provider table and guards to the browser-safe core (provider ids deepgram/custom, pin type, custom-endpoint config type, isX guards) mirroring `src/core/search.ts`, and verify a new core unit test enumerates providers and guards round-trips
- [x] 1.2 Extend `DictationSettings` in `src/core/settings.ts` (provider pin + custom endpoint config) and the sanitize/resolution chain, and verify existing settings tests still pass plus new cases for absent-pin defaults
- [x] 1.3 Extend `parseDictationSettingsBody` in `src/server/settings-body.ts` with the provider pin (`custom` is server-managed by the endpoint route and is dropped from PUT bodies; URL validation lives in the endpoint mutation, task 2.4) and verify settings-body tests pass for valid/invalid bodies

## 2. Server provider resolution and credentials

- [x] 2.1 Implement `src/server/stt.ts`: pure `resolveSttProviderFor(pin, deepgramKeyPresent, customConfig, customKeyPresent)` returning provider + honest reason, plus `sttStatus()` reading settings and keys fresh; verify resolver unit tests mirror the search resolver cases (both-present, pinned-missing, none-configured, key-only, endpoint-only)
- [x] 2.2 Add the `CUSTOM_STT_API_KEY` auth var and its URL+mode binding following `src/server/custom-provider-auth.ts` / `src/core/custom-provider-auth.ts` (env wins, key never forwarded to a mismatched URL, mismatch disables), and verify binding unit tests mirror the chat custom-provider crash cases
- [x] 2.3 Add `GET /api/stt/status` returning the resolved provider + reason and verify a route test covers keyless, endpoint-configured, and pinned-missing states with no key material in any response body
- [x] 2.4 Implement the endpoint mutation pair mirroring the chat custom provider: `GET /api/stt/endpoint` (config + key meta + etag; no key material) and `POST/DELETE /api/stt/endpoint` (etag/if-match, URL validation naming the violated rule, re-consent on URL change, env-owns-key, atomic two-store commit with rollback; the settings PUT preserves the stored `custom`), and verify route tests mirror the chat custom-provider crash cases (stale etag, env-owned key, reuse-without-consent, interrupted commit)

## 3. Transcription proxy route

- [x] 3.1 Implement `POST /api/stt/transcribe`: accept the WAV upload with bounded size, forward as multipart to `<base>/v1/audio/transcriptions` with `response_format=json`, optional bound `Authorization`, and pass-through `language`; parse `text` from the JSON response; verify a route test (mirroring `tests/stt-token-route.test.ts`) covers success, upstream error mapping, unconfigured provider, missing text, and oversized upload refusal
- [x] 3.2 Verify no route path returns the stored key: add the masked/absent assertion to the route test suite and grep-check the proxy response shapes

## 4. Renderer batch transport

- [x] 4.1 In `components/dictation.tsx`, resolve the provider before start via the status route (cached like the dictation language) and branch `useDictation`: custom runs buffer worklet frames instead of opening a socket, keeping the optimistic meter, recording-owner, phase, and destination machinery unchanged; verify the dictation flow tests pass with a fake Deepgram socket unchanged
- [x] 4.2 Implement the WAV wrapper (44-byte RIFF/PCM16/16 kHz/mono header + concatenated Int16 frames) as a pure exported helper and verify a unit test builds a WAV from synthetic frames with correct header fields and byte length
- [x] 4.3 Wire stop/finish/cancel for the custom path: stop POSTs once via `AbortController`, parses `text` into the finals buffer, then runs the existing cleanup/flush/waiter path; cancel aborts the in-flight POST and discards; submit-path `finish()` resolves only after delivery or rejects on cancel; verify dictation flow tests with a fake fetch cover success, endpoint error, cancel-during-flight, and finish-awaits-delivery
- [x] 4.4 Make the idle keyless/error line provider-aware (Deepgram-key-missing links the existing key row; endpoint-unconfigured links the Dictation endpoint editor) and verify the deep-link behavior in the picker/flow tests (the status route carries a machine-readable `missing` kind — no reason-text pattern matching)
- [x] 4.5 Enforce the buffered-run duration bound in the renderer: at `STT_MAX_RUN_MS` the batch ROLLS (owner decision, 2026-12-14) — the completed batch is transcribed while recording continues into the next one, and stop transcribes the final partial batch; batches POST strictly in speech order; verify a flow test drives a run past the bound

## 5. Settings UI

- [x] 5.1 Add the provider pin/status row (live reason line, mirroring the search engine row) and the custom-endpoint editor (base URL, keyless/API-key, optional key with re-consent on URL change, saving through `POST /api/stt/endpoint`) to the Providers → Dictation group in `components/settings/keys-section.tsx`; the language and pin rows compose the whole `{language, provider}` section on every PUT (the search-row pattern — `custom` stays server-managed), and verify section tests cover save, validation errors, URL-change key consent, and the updated setup hint
- [x] 5.2 Adjust the language row labeling for provider context (Nova-3 list unchanged, pass-through note) and verify the dictation-language tests still pass

## 6. Documentation and integration

- [x] 6.1 Update `docs/getting-started.md` (dictation section: custom endpoint setup), `docs/custom-providers.md` (STT endpoint cross-reference), and the README dictation line, and verify documented flows match the shipped UI labels
- [x] 6.2 Run the full suite (`npm test`), typecheck, and lint; verify no regressions and that the new suites (resolver, binding, routes, flows, WAV helper) all pass

## 7. Endpoint test (owner follow-up, 2026-12-14)

- [x] 7.1 Add `?test=1` to the transcription proxy: target the CONFIGURED custom endpoint regardless of the active pin, keep every existing gate (bounded WAV, bound key, error mapping); route tests cover unconfigured refusal, pin independence, and surfaced endpoint errors
- [x] 7.2 Add the editor "Test" button: silent-WAV request, inline verbatim outcome (success text or the endpoint's own error), disabled for unsaved draft edits with the saved-endpoint explanation; UI tests cover the saved-only affordance, success/failure outcomes, and the unsaved-edit lock
- [x] 7.3 Relabel the provider menu's marks to "configured"/"not configured" (they only reflect what is stored); update the spec delta (Endpoint transcription test) and design (D7)

## Workflow follow-up

- After implementation: `openspec validate custom-stt-endpoint`, resolve findings, then archive via the archive workflow when the owner confirms.
