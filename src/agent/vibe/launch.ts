import { spawn } from "node:child_process";
import { getVibeBinary } from "./binary.ts";
import { inspectVibeInstallation, readVibeVersion, type ReadVibeVersion } from "./installation.ts";
import type { RunVibe } from "./stream.ts";

export class VibeLaunchError extends Error {}

/** Injectable seams keep all verification offline; production uses the installed CLI. */
export function createVibeLauncher({
	findBinary = getVibeBinary,
	readVersion = readVibeVersion,
	spawnProcess = spawn,
}: {
	findBinary?: () => string | null;
	readVersion?: ReadVibeVersion;
	spawnProcess?: typeof spawn;
} = {}): RunVibe {
	return async (args, options) => {
		if (options.signal?.aborted) throw new VibeLaunchError("Request was aborted");
		const binary = findBinary();
		if (!binary) return null;
		const status = await inspectVibeInstallation(() => binary, readVersion);
		if (status.state === "update-required") {
			throw new VibeLaunchError(`Vibe ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; update Vibe outside LearnHarness.`);
		}
		if (status.state !== "meets-minimum") {
			throw new VibeLaunchError("Vibe's version could not be checked. Check your installation outside LearnHarness and try again.");
		}
		if (options.signal?.aborted) throw new VibeLaunchError("Request was aborted");
		return spawnProcess(binary, args, { cwd: options.cwd, env: options.env, stdio: "pipe" });
	};
}
