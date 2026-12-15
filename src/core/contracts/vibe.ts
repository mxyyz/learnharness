export const VIBE_PROVIDER = "vibe";

/** Installation/version only. Never an authentication, quota, or billing verdict. */
export interface VibeStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
}

// The agent-socket protocol this integration serves (protocolVersion 2) was
// verified on 3.2.3, the first release with the channel; the handshake fails
// closed on other protocol versions.
export const VIBE_MINIMUM_VERSION = "3.2.3";
