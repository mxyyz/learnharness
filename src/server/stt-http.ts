/** The dictation custom STT endpoint's connect/disconnect workflow (custom
 *  STT endpoint change, 2026-12-14): the same host-request, credential-
 *  binding and optimistic-write boundaries as the chat custom endpoint
 *  (custom-provider-http.ts) — etag/if-match over a private snapshot,
 *  URL validation naming the violated rule, re-consent on URL change,
 *  env-owns-key, atomic two-store commit with rollback. No secret reaches
 *  GET. No discovery probe (owner stance: shape-only validation at save,
 *  matching the auth-key catalog) — the resolver and the transcription
 *  proxy read fresh at use time, so a saved endpoint activates with no
 *  restart. */
import { createHmac, randomBytes } from "node:crypto";
import { normalizeBaseUrl } from "../core/settings.ts";
import type { CustomSttSettings } from "../core/stt.ts";
import type { CustomAuthBinding } from "../core/custom-provider-auth.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { readCustomSttAuth } from "../store/auth.ts";
import { customSttAuthState, customSttKeyAuthorized, persistCustomSttAuth } from "./stt-auth.ts";
import { desktopAPIAuthorized } from "./desktop-access.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";

const revisionKey = Symbol.for("learnharness.stt-endpoint-revision");
const globals = globalThis as typeof globalThis & { [revisionKey]?: Buffer };
const secret = globals[revisionKey] ??= randomBytes(32);
const failure = (error: string, status = 400) => Response.json({ error }, { status });
const stale = () => failure("Dictation endpoint configuration or credentials changed. Reload configuration and retry.", 409);

function snapshot(inspectKey = false) {
	const record = readSettings() ?? { version: 1 };
	const custom = record.dictation?.custom;
	// Keyless never looks up a key for authentication or revision generation.
	// An explicit API-key inspection is used only after the user selects that mode.
	const auth = customSttAuthState(inspectKey);
	const key = auth.key;
	// Public revisions contain configuration only, never credential material.
	// Effective credentials are compared privately across the awaited read.
	const etag = `"${createHmac("sha256", secret).update(JSON.stringify([custom ?? null, auth.binding ?? null, auth.readable])).digest("base64url")}"`;
	return { record, custom, auth, key, etag };
}

function response(body: object) {
	return Response.json(body, { headers: { etag: snapshot().etag, "cache-control": "no-store" } });
}

export function sttEndpointGet(request: Request): Response {
	const inspect = new URL(request.url).searchParams.get("authMode") === "apiKey";
	const current = snapshot();
	const s = snapshot(inspect || current.custom?.authMode === "apiKey");
	return response({
		baseUrl: s.custom?.baseUrl ?? "",
		authMode: s.custom?.authMode ?? "keyless",
		keyPresent: Boolean(s.key),
		keySource: s.auth.source,
		keyReuseRequired: Boolean(s.key) && !customSttKeyAuthorized(s.custom, s.auth),
	});
}

function authorized(request: Request): boolean {
	const desktop = process.env.LH_DESKTOP_SERVER === "1" || Boolean(process.env.LH_DESKTOP_API_SECRET);
	if (desktop) return desktopAPIAuthorized(request.headers);
	const origin = request.headers.get("origin");
	if (!origin || origin === "null") return false;
	try {
		// Next's standalone Request URL can use its internal hostname. Match
		// the actual addressed Host through the app's existing origin seam;
		// never trust forwarded-origin headers.
		return origin === subscriptionRequestOrigin(request)
			&& (!request.headers.has("sec-fetch-site") || request.headers.get("sec-fetch-site") === "same-origin");
	} catch { return false; }
}

/** Auth pair FIRST, matching config nonce SECOND. Any interrupted/failed
 * cross-file publication is durably unusable, including with a real env key.
 * Best-effort rollback restores the entire old pair, never just its secret.
 * Only dictation.custom changes here — the section's language + provider pin
 * (user state) ride along untouched, exactly as every settings PUT preserves
 * custom. */
function commit(custom: CustomSttSettings | undefined, binding?: CustomAuthBinding, fileKey?: string): void {
	const latest = readSettings() ?? { version: 1 };
	const oldAuth = binding ? readCustomSttAuth() : undefined;
	let published = false;
	try {
		if (binding) { persistCustomSttAuth(binding, fileKey); published = true; }
		if (custom) {
			writeSettings({ ...latest, dictation: { ...latest.dictation, custom } });
		} else if (latest.dictation) {
			const { custom: _old, ...rest } = latest.dictation;
			writeSettings({ ...latest, dictation: rest });
		} else {
			writeSettings(latest);
		}
	} catch {
		if (published && oldAuth) {
			try { persistCustomSttAuth(oldAuth.binding, oldAuth.fileKey()); } catch { /* durable nonce mismatch fails closed after restart */ }
		}
		throw new Error("Unable to save the Dictation endpoint. Reload configuration and retry.");
	}
}

export async function sttEndpointMutation(request: Request): Promise<Response> {
	if (!authorized(request)) return failure("Dictation endpoint configuration requires a trusted same-origin request.", 403);
	if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return failure("JSON content-type is required.", 415);
	try {
		// Next can represent an empty DELETE as a zero-byte stream rather
		// than null. Bound it either way; only DELETE permits an empty body.
		const body = await readBoundedJson(request, 64 * 1024, request.method === "DELETE");
		if (!body || typeof body !== "object" || Array.isArray(body)) return failure("Invalid JSON body");
		const raw = body as Record<string, unknown>;
		const before = snapshot(raw.authMode === "apiKey");
		if (!before.auth.readable) return failure("Authorization storage is unavailable. No changes were saved.", 500);
		if (request.headers.get("if-match") !== before.etag) return stale();
		if (request.method === "DELETE") {
			commit(undefined, { version: 1, id: randomBytes(16).toString("hex"), authMode: "disabled" });
			return response({ ok: true });
		}
		if (request.method !== "POST") return failure("Unsupported method", 405);
		const base = normalizeBaseUrl(typeof raw.baseUrl === "string" ? raw.baseUrl : "");
		if (!base) return failure("Base URL must be http(s), with no credentials, query or fragment.");
		if (raw.authMode !== "keyless" && raw.authMode !== "apiKey") return failure("Choose Keyless or API key authentication.");
		const authMode = raw.authMode;
		if (raw.key !== undefined && typeof raw.key !== "string") return failure("API key must be a string.");
		const supplied = typeof raw.key === "string" ? raw.key.trim() : undefined;
		if (authMode === "apiKey" && supplied === "") return failure("Choose Keyless to clear authentication.");
		const envOwned = before.auth.source === "env";
		if (envOwned && supplied) return failure("Environment owns the effective key. Change the environment or explicitly reuse that key.");
		// A shadowed file key is not the key that will run. Require consent for
		// the actual environment key when authorizing a different endpoint.
		const hasNewEffectiveKey = Boolean(supplied) && !envOwned;
		const changedTarget = before.custom?.baseUrl !== base;
		if (authMode === "apiKey" && (changedTarget || !customSttKeyAuthorized(before.custom, before.auth)) && !hasNewEffectiveKey && raw.reuseKey !== true) {
			return failure("Enter a new key or explicitly allow reuse of the effective existing key for this URL.");
		}
		const effectiveKey = authMode === "apiKey" ? (envOwned ? before.key : supplied || before.key) : undefined;
		if (authMode === "apiKey" && !effectiveKey) return failure("API key mode requires an effective key.");
		// No discovery probe (owner stance: shape-only validation) — nothing
		// is awaited between snapshot and commit; the if-match above guards
		// client-side staleness exactly like the chat mutation.
		const id = randomBytes(16).toString("hex");
		const fileKey = authMode === "keyless" ? undefined : supplied && !envOwned ? supplied : before.auth.fileKey;
		const fileKeyBaseUrl = authMode === "apiKey" ? envOwned ? before.auth.binding?.fileKeyBaseUrl : base : undefined;
		const binding: CustomAuthBinding = { version: 1, id, baseUrl: base, authMode, ...(fileKey && fileKeyBaseUrl ? { fileKeyBaseUrl } : {}) };
		commit({ baseUrl: base, authMode, credentialBindingId: id }, binding, fileKey);
		return response({ ok: true });
	} catch (error) {
		return failure(error instanceof CustomBodyLimitError ? "Configuration body exceeds 64 KiB." : error instanceof SyntaxError ? "Invalid JSON body." : "Unable to save the Dictation endpoint. Reload configuration and retry.", error instanceof CustomBodyLimitError ? 413 : error instanceof SyntaxError ? 400 : 500);
	}
}
