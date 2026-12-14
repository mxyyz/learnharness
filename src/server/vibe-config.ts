import { getVibeBinary } from "../agent/vibe/binary.ts";
import { inspectVibeInstallation, readVibeVersion, type ReadVibeVersion } from "../agent/vibe/installation.ts";
import { VIBE_MINIMUM_VERSION, type VibeStatus } from "../core/contracts/vibe.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. Existing runs retain
 * their engines; only new chat/job/extraction/compaction admissions consult it. */
export function vibeEnabled(): boolean {
	return settingsStore.readSettings()?.vibe?.enabled === true;
}

/** The agent-socket channel does not exist on Windows (the CLI exits with a
 * usage error there), so the provider is offered on Linux/macOS only. */
export function vibePlatformSupported(): boolean {
	return process.platform !== "win32";
}

/** The last installation probe's status. Unprobed reads version-unchecked,
 * so availability fails closed until refreshConnectionCatalog (the catalog
 * request path) or the status endpoint has actually probed the binary. */
let installation: VibeStatus | null = null;

/** Probe the installed binary and cache the result for the sync reads
 * below. The status endpoint's "Check again" and the catalog refresh call
 * this; the injectables exist for the offline tests. */
export async function refreshVibeInstallation(
	findBinary: () => string | null = getVibeBinary,
	readVersion: ReadVibeVersion = readVibeVersion,
): Promise<VibeStatus> {
	installation = await inspectVibeInstallation(findBinary, readVersion);
	return installation;
}

export function vibeInstallation(): VibeStatus {
	return installation ?? { state: "version-unchecked", version: null, minimumVersion: VIBE_MINIMUM_VERSION };
}

/** Installation/opt-in availability only, never authenticated readiness:
 * enabled + platform supported + probed to meet the minimum version. */
export function vibeAvailable(): boolean {
	return vibeEnabled() && vibePlatformSupported() && vibeInstallation().state === "meets-minimum";
}
