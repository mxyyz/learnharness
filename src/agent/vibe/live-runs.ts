/** The live-run registry (twin of claude-code's live-processes, minus the
 * idle timer): a run holding a learner question stays alive across turns —
 * the CLI blocks on its agent-socket call until the learner's answer
 * arrives as that call's tool result next turn, so the "process" to keep
 * findable is the waiting CLI run.
 *
 * No host-side idle kill (design D2 rejected that machinery): the CLI's own
 * tool timeout — the 1800 s the handshake declares — bounds a call nobody
 * answers, and SIGTERM/−32002 stops settle the run resumably before that. */
export type LiveVibeRun = { readonly owner: symbol; readonly sessionId: string | undefined; toolCallIds: string[]; kill(): void };

const liveRuns = new Set<LiveVibeRun>();

function hasSameIds(ids: string[], otherIds: string[]): boolean {
	return ids.length === otherIds.length && new Set(otherIds).size === otherIds.length && ids.every((id) => otherIds.includes(id));
}

export function getLiveVibeRun(toolCallIds: string[], owner: symbol, sessionId: string | undefined): LiveVibeRun | null {
	if (!sessionId || toolCallIds.length === 0) return null;

	for (const run of liveRuns) {
		if (run.owner === owner && run.sessionId === sessionId && hasSameIds(run.toolCallIds, toolCallIds)) return run;
	}

	return null;
}

export function addLiveVibeRun(run: LiveVibeRun): void {
	removeLiveVibeRun(run);
	liveRuns.add(run);
}

export function removeLiveVibeRun(run: LiveVibeRun): void {
	liveRuns.delete(run);
}
