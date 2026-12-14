/** The dictation custom STT endpoint's credential composition (custom STT
 *  endpoint change, 2026-12-14): the custom-provider-auth.ts discipline
 *  under the STT pair's own reserved names. File credentials and their
 *  authorization are read from the same atomic record, never a stale
 *  fill-gapped env copy; env wins; a binding mismatch disables the
 *  provider rather than forwarding the key to a different URL. */
import { CUSTOM_STT } from "../core/auth-keys.ts";
import { authEnvRecord } from "../core/auth-env.ts";
import { customSttBindingMatches, type CustomAuthBinding } from "../core/custom-provider-auth.ts";
import type { CustomSttSettings } from "../core/stt.ts";
import { readCustomSttAuth, writeCustomSttAuth } from "../store/auth.ts";

export interface CustomSttAuthState {
	readable: boolean;
	binding?: CustomAuthBinding;
	key?: string;
	fileKey?: string;
	source: "env" | "file" | "none";
}
/** requiredConfig prevents even credential resolution until startup/runtime
 * authorization matches. Explicit UI inspection/probe authorization omits it. */
export function customSttAuthState(inspectKey = false, requiredConfig?: CustomSttSettings): CustomSttAuthState {
	try {
		const snapshot = readCustomSttAuth();
		const result: CustomSttAuthState = { readable: true, binding: snapshot.binding, source: "none" };
		if (!inspectKey || (requiredConfig && !customSttBindingMatches(requiredConfig, snapshot.binding))) return result;
		result.fileKey = snapshot.fileKey();
		const record = authEnvRecord();
		const envKey = process.env.LH_IGNORE_ENV_KEYS !== "1" && record.realEnv.has(CUSTOM_STT.envVar) ? process.env[CUSTOM_STT.envVar] : undefined;
		result.source = envKey !== undefined ? "env" : result.fileKey !== undefined ? "file" : "none";
		result.key = (envKey ?? result.fileKey)?.trim() || undefined;
		return result;
	} catch { return { readable: false, source: "none" }; }
}
export function customSttKeyAuthorized(cs: CustomSttSettings | undefined, state: CustomSttAuthState): boolean {
	return cs?.authMode === "apiKey" && state.readable && customSttBindingMatches(cs, state.binding) && Boolean(state.key) && (state.source === "env" || state.binding?.fileKeyBaseUrl === cs?.baseUrl);
}
/** Reflect only after the atomic pair is committed. Runtime file resolution
 * does not rely on this compatibility mirror, including after a failed write. */
export function persistCustomSttAuth(binding: CustomAuthBinding | undefined, fileKey: string | undefined): void {
	writeCustomSttAuth(binding, fileKey);
	const record = authEnvRecord();
	if (!record.realEnv.has(CUSTOM_STT.envVar)) {
		if (fileKey === undefined) { delete process.env[CUSTOM_STT.envVar]; record.fillGap.delete(CUSTOM_STT.envVar); }
		else { process.env[CUSTOM_STT.envVar] = fileKey; record.fillGap.add(CUSTOM_STT.envVar); }
	}
}
