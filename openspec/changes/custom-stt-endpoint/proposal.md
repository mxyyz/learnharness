# Proposal

## Why

Dictation is cloud-Deepgram-only: it needs a `DEEPGRAM_API_KEY` (with the Member role) and streams every utterance to `api.deepgram.com`. Users running a local llama.cpp `llama-server` with an audio model (Qwen3-ASR, Voxtral, Ultravox, gemma-4 audio, ...) — or any other OpenAI-transcriptions-compatible server — already have speech-to-text on their machine, but the app cannot use it. The app is local-first and BYOK for chat (custom OpenAI-compatible endpoint); dictation is the one input surface that still forces a cloud key. This change lets dictation run against a user-configured transcription endpoint, keeping audio local when the user chooses to.

## What Changes

- Add a **custom STT endpoint** provider for dictation: a user-configured base URL served by llama.cpp's OpenAI-compatible `POST /v1/audio/transcriptions` (multipart upload; `response_format=json` returning a `text` field). Non-secret config lives in the settings record, exactly like the chat custom provider's `settings.json.customProvider`.
- **Batch transcription transport**: for the custom provider the renderer buffers the existing linear16 PCM during a run, wraps it as WAV, and POSTs it once at stop through a new app-server proxy route (e.g. `POST /api/stt/transcribe`), which forwards to the configured endpoint. The transcript then flushes through the existing deferred-transcript path (meter-only while recording, one append at stop). No second streaming protocol is introduced; the Deepgram WebSocket engine is untouched.
- **Provider resolution mirrors search** (`src/core/search.ts` / `src/server/search.ts`): Deepgram is live iff its key is present, the custom endpoint is live iff it is configured, an explicit pin (`dictation.provider`) decides when both are available, and nothing silently falls back — an unavailable provider is reported with an honest reason.
- **Language pass-through**: the existing language preference is sent as the transcription request's `language` field when the provider supports it; "Multilingual" omits the field. The Nova-3 picker stays Deepgram-labeled.
- **Credentials mirror the chat custom provider**: keyless by default for local servers; an optional API key lives server-side (auth.json / env) and is bound to the endpoint URL and auth mode via the same binding contract as `CUSTOM_OPENAI_API_KEY` — the renderer never holds it.
- **Settings UI** in the existing Providers → Dictation group: provider pin/status row (with the live reason, like the search engine row) and a custom-endpoint editor (base URL, keyless/API-key, optional key) reusing the chat custom-endpoint editor's validation rules (http/https only, no embedded credentials, query strings, fragments, or discovery redirects; private-network addresses allowed).
- **Not a plugin**: verified during exploration — plugins consume dictation through `usePluginDictation` (a thin wrapper over the host engine) and the plugin API exposes no custom transports or credential DTOs. An STT provider is host infrastructure (settings, keys, engine) and stays in the host.

Out of scope (explicitly deferred):
- llama.cpp's realtime `WebSocket /v1/realtime?intent=transcription` leg (a future change with its own design pass).
- Model discovery, health polling, or capability probes of the transcription endpoint (shape-only validation at save time, same owner stance as the auth-key catalog: no live pings).
- Any change to the Deepgram streaming engine's behavior.
- A per-surface or per-plugin provider override (the provider is app-wide, like the dictation language).

## Capabilities

### New Capabilities
- `dictation-providers`: Choosing and running the speech-to-text backend for dictation — provider resolution (Deepgram vs custom endpoint), custom-endpoint configuration and credential binding, the server-side transcription proxy, language pass-through, and the renderer's batch transport for the custom provider.

### Modified Capabilities
<!-- None: the project has no existing specs (openspec list --specs is empty), so this change introduces the dictation-providers capability rather than modifying one. -->

## Impact

- **Core (browser-safe)**: `src/core/dictation.ts` (language table stays; provider pin types/guards or a sibling port module mirroring `src/core/search.ts`); `src/core/settings.ts` `DictationSettings` grows the provider pin + endpoint config; `src/core/auth-keys.ts` / `src/core/custom-provider-auth.ts` for the custom STT key id and binding shape.
- **Server**: new `src/server/stt.ts` (provider resolution, mirroring `search.ts`); `src/server/settings-body.ts` (`parseDictationSettingsBody` accepts the pin + endpoint config with chat-custom-provider URL validation); new route `app/api/stt/transcribe` (audio proxy; mirrors `app/api/stt/token`'s server-side key discipline); endpoint auth following `src/server/custom-provider-auth.ts`.
- **Renderer**: `components/dictation.tsx` — a provider branch in `useDictation` (buffer PCM, POST at stop, parse text into the existing final-transcript buffer); the keyless/error deep-link line becomes provider-aware; warm-token logic stays Deepgram-only.
- **Settings UI**: `components/settings/keys-section.tsx` Dictation group (provider pin row + endpoint editor + updated hint); `components/dictation-language.tsx` label adjustments.
- **Docs**: `docs/getting-started.md` (dictation section), `docs/custom-providers.md` (STT mention), `README.md` dictation line.
- **Tests**: mirror the existing suites — server resolver tests (like search), `settings-body` tests, a `stt-transcribe-route` test (like `stt-token-route.test.ts`), and batch-transport dictation flow tests (fake fetch, like the fake WebSocket in `tests/dictation-flow.test.tsx`).
- **No new dependencies.** Audio volume is unchanged (16 kHz mono PCM ~ 32 KB/s); the proxy route needs a bounded request size and a duration cap for the buffered run.
