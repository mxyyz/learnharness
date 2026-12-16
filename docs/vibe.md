# Vibe CLI

LearnHarness can use an externally installed **Vibe CLI** (Mistral's terminal coding agent) as a model provider. This is separate from the Mistral API. The CLI owns authentication, model access, and billing; usage is on the Mistral plan or account the CLI is signed in to. LearnHarness does **not** guarantee subscription-only use beyond its own environment hygiene (below).

## Set up

1. [Install and authenticate Vibe](https://docs.mistral.ai/vibe/code/cli/install-setup) outside LearnHarness, on **the machine running the LearnHarness server**, under its OS user. No always-running CLI process is needed. The one-line installer (`curl -LsSf https://mistral.ai/vibe/install.sh | bash`) installs `uv` if needed and the `mistral-vibe` package, making `vibe` available on your `PATH`; manual installs use `uv tool install --python 3.14 mistral-vibe` or `pipx install mistral-vibe` (Python 3.12+). Run `vibe` in a project once and complete its setup wizard to sign in — **Launch browser** with a Mistral account (plan billing) or an API key. Rerun with `vibe --setup`; `vibe --version` verifies the install; `vibe update` updates it.
2. Make the executable discoverable in that server's `PATH` or a known installation location: `~/.local/bin` (the `uv`/`pipx` default) or `/usr/local/bin`. Desktop launch environments may differ from terminals.
3. Enable **Settings → Providers → External CLI → Vibe**. This app-wide opt-in is **off by default**. Use **Check again** to refresh installation status.
4. Select a Vibe model: `mistral-large-4-0`, `mistral-medium-latest`, `zai-glm-5-3`, `zai-glm-5-3-flash`, `zai-glm-5-3-flash-vibe-free`, or `deepseek-v4-1-flash-1017`. These are exact CLI `--model` aliases (the dated snapshot id is pinned where the plan catalog publishes one), not pinned underlying versions.

The minimum version is **3.2.3** ([contract](../src/core/contracts/vibe.ts)). The check runs only `--version`, not authentication or inference; output such as `vibe 3.2.3` is accepted. Passing proves neither account access, quota, billing method, nor complete protocol compatibility.

**Linux and macOS only.** Vibe itself runs on Windows, but the integration's agent-socket tool channel does not exist there yet; LearnHarness never offers the provider on `win32`, even with the opt-in on and a valid binary.

Install, update, sign in, and change CLI accounts externally. LearnHarness has no CLI account-status or reauthentication control. Disabling the opt-in blocks future requests — background admissions refuse immediately, and the next chat turn is unavailable — without rewriting model selections or signing out the CLI; it does not interrupt an already admitted turn. Use normal cancellation for running work.

## What goes through the CLI

LearnHarness keeps control of its agent loop, tools, questions, saved history, and jobs. It supplies prompts, relevant history, and tool results to the CLI's configured service.

Each turn is one `vibe -p` invocation carrying the new user input, with `--output streaming` (journal export), `--output-dir`, a `--system-prompt-file` pinning LearnHarness's teaching prompt, `--model` and `--thinking` (the model's own level words; LH "off" omits the flag), a `--time-limit`, `--approval-policy ask`, and LearnHarness's loopback **agent socket**. The launcher sets `VIBE_SESSION_LOGGING__SAVE_DIR` under the LearnHarness data dir (session journals are never written to `~/.vibe`), disables telemetry and update checks, and **force-strips `MISTRAL_API_KEY`** from the child environment even when present in the shell — the CLI runs on the account's subscription, and an ambient key would reroute billing to it. Original launch-environment credentials and native CLI authentication otherwise remain available and may affect billing. LearnHarness does not copy its saved API keys into this provider.

Each child runs without a shell in an empty temporary working directory. LearnHarness serves its own declared tools over a token-protected loopback agent socket (the CLI's native tool channel, verified on 3.2.3): one connection per tool request, with per-call identity and attribution to the chat's session. A held call parks the run — the CLI process waits (up to the negotiated tool timeout, 30 minutes) while the learner answers, and the answer continues that same process. Vibe-own tools are denied deterministically by `--approval-policy ask`. Streamed journal **effect entries are metadata only**: execution requires the authenticated socket request; effect lines are never admitted as content.

These are integration boundaries, **not an OS sandbox or a provider-policy certification**. The shared `~/.vibe` (user config, credentials) remains available. Bounded CLI stderr is logged when the process closes, so server logs can contain CLI diagnostics.

## Sessions, reuse, and cancellation

The persisted LearnHarness transcript—not a CLI saved session—is authoritative. The first turn of a chat starts the CLI's native session with `--session-id <chatUuid>` (LearnHarness picks the UUID); later turns continue with `--resume <chatUuid>`, and the CLI replays its own history so the model sees the whole conversation. Resume streaming covers only the new run.

If resume fails because the session is gone (or after a model switch or a thinking-level change — the CLI accepts `--model` and `--thinking` only on a new session), the turn starts a fresh session whose prompt is composed with full context from the LearnHarness record; recovery never loses the conversation. A dead session is detected and rotated automatically on the next turn, and resumed turns carry neither flag: the CLI pins the session's model and thinking word.

There is no idle expiry: a run parked on a held tool call stays alive until it is answered or aborted. Abort answers a held call with the socket's stop protocol (or terminates the process when nothing is held); the session stays resumable. Replies arrive **per message, not per token** — streaming shows message-at-a-time, with reasoning surfaced as thinking.

**Background jobs and the CLI's built-in `wait` tool.** Background jobs (PDF extraction, sub-agent work) are fire-and-forget: LearnHarness delivers a finished job's result to the teacher as a wake message once the teacher's own run ends — typically within a second. The CLI also ships a built-in `wait` tool (it waits for Vibe's *own* subagents, which never exist under the harness), and a model that calls it parks its whole turn until the wait times out. LearnHarness's system prompt forbids the tool — verified live: the model refuses it even when directly instructed — but a determined model can still self-wait; such a stall is bounded by the run's time limit. The wake arrives when the run finally ends.

## Usage and troubleshooting

Tokens come from the run export (input, output, cached counts) and are metered like any provider's usage. The total follows the CLI's own convention: **input + output** — the cached subset is already inside the input count and is recorded only as an informational `cacheRead` bucket. The export exists only when the run ends, so a multi-run turn records usage on its **final** message. The CLI also copies its session journal (`session/`) next to the export on every exit, and that journal carries the CLI's own context gauge — the last reply's usage as the CLI gauges it — which anchors the context meter and the compaction trigger, so a multi-call run reads its true context size rather than a multi-call sum. When the journal is absent (an older CLI, a killed process) or its gauge is flagged stale (`context_unmeasured`), the meter falls back to the export-based reading as before. An orderly stop still waits for the export, so aborted turns carry the run's usage too — only a run killed with its process (a server restart) records zeros. Context metering uses the plan's catalog window (1M or 262k per model) — there is no CLI-reported budget probe.

Dollar costs remain **unpriced** and menus say **CLI billing**; subscription runs report a zero dollar cost that is never displayed. Token counts are real; the absent dollars are not free inference. Check actual charges and entitlements independently. See [accounting](compaction-accounting.md).

| Symptom | Check |
| --- | --- |
| Model absent/unavailable | Enable opt-in; check executable discovery under the server's OS user/environment. |
| Not found, unchecked, or update required | Repair/update the external executable (`vibe update`), then **Check again**. The bounded version probe times out after five seconds. |
| Meets minimum but requests fail | Check native authentication, model access, and quota externally. |
| Model refused to complete the request | The provider declined the request. LearnHarness displays any refusal explanation from the run export; missing details leave the generic refusal message. |
| Requests end in an error | The run export's error message is surfaced (usage/configuration or infrastructure failure). |
| Teacher silent after dispatching a background job | The model may have called the CLI's built-in `wait` tool (see above); the stall ends when the wait times out or the run hits its time limit, and the job's result is delivered then. |
| Answer starts a new process | Expected after a failed resume, model switch, or session rotation. |
| No dollar estimate | CLI-controlled billing—not zero usage. |

## Maintainer entry points

[`src/agent/vibe/`](../src/agent/vibe/) contains binary discovery/version probing, the static model provider, the stream adapter (launch, journal interpretation, outcome mapping, abort), and session bookkeeping. The engine is registered in [`models.ts`](../src/agent/models.ts); settings status is exposed by [`server/vibe.ts`](../src/server/vibe.ts).

The `tests/vibe-*.test.*` suites use a synthetic CLI process (`tests/fixtures/vibe/fake-vibe.mjs`). They cover adapter contracts, not live account eligibility, provider approval, billing, or lesson quality.
