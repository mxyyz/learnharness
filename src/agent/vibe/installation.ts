import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { VIBE_MINIMUM_VERSION, type VibeStatus } from "../../core/contracts/vibe.ts";
import { getVibeBinary } from "./binary.ts";

export type ReadVibeVersion = (binary: string) => Promise<string>;

/** No shell, auth-status command, model call, or credential-file inspection. */
export const readVibeVersion: ReadVibeVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

export async function inspectVibeInstallation(
	findBinary: () => string | null = getVibeBinary,
	readVersion: ReadVibeVersion = readVibeVersion,
): Promise<VibeStatus> {
	const base = { version: null, minimumVersion: VIBE_MINIMUM_VERSION };
	const binary = findBinary();
	if (!binary) return { ...base, state: "not-found" };
	try {
		const output = await readVersion(binary);
		// `vibe --version` prints "vibe 3.2.3". Compare and expose only the
		// first three parts. Never expose arbitrary CLI stdout or an absolute path.
		const match = /^(?:vibe )?(\d+)\.(\d+)\.(\d+)(?:\.\d+)?$/.exec(output.trim());
		if (!match) return { ...base, state: "version-unchecked" };
		const parts = match.slice(1).map(Number);
		if (!parts.every(Number.isSafeInteger)) return { ...base, state: "version-unchecked" };
		const minimum = VIBE_MINIMUM_VERSION.split(".").map(Number);
		const differing = parts.findIndex((part, index) => part !== minimum[index]);
		const meetsMinimum = differing === -1 || parts[differing]! > minimum[differing]!;
		return { ...base, version: parts.join("."), state: meetsMinimum ? "meets-minimum" : "update-required" };
	} catch {
		return { ...base, state: "version-unchecked" };
	}
}
