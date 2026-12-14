"use client";

import { useSyncExternalStore } from "react";
import type { SttStatus } from "@/src/core";
import { onSettingsSaved } from "@/components/settings-signal";

const INITIAL = { status: null as SttStatus | null, error: null as string | null };
const LOAD_ERROR = "Could not load dictation status. Try again.";

/** One resolved dictation STT provider (GET /api/stt/status), cached like
 *  the dictation language (custom STT endpoint change, task 4.1): the run's
 *  start reads the confirmed answer instead of paying a fetch, and a saved
 *  key or endpoint anywhere re-reads immediately — a key landing in Settings
 *  must be live on the very next click, not after a restart. The factory
 *  keeps transport tests isolated without a second persistence path. */
export function createDictationStatusStore(request: typeof fetch) {
	let snapshot = INITIAL;
	let reading: Promise<SttStatus> | null = null;
	let revision = 0;
	let needsRead = true;
	const listeners = new Set<() => void>();
	const publish = (patch: Partial<typeof INITIAL>) => {
		snapshot = { ...snapshot, ...patch };
		for (const listener of listeners) listener();
	};

	/** The payload's shape is checked — a drifted route fails loudly here
	 *  (the store's consumers branch on provider/missing, so a wrong shape
	 *  must never masquerade as a resolution). */
	function parse(body: unknown): SttStatus {
		const status = body as SttStatus;
		const providerOk = status.provider === null || status.provider === "deepgram" || status.provider === "custom";
		const missingOk = status.missing === null || status.missing === "deepgram-key" || status.missing === "endpoint" || status.missing === "endpoint-key";
		if (typeof status?.available !== "boolean" || !providerOk || typeof status.reason !== "string" || !missingOk) throw new Error();
		return status;
	}

	function load(refresh = false): Promise<SttStatus> {
		if (reading && !refresh) return reading;
		if (!refresh && !needsRead && snapshot.status) return Promise.resolve(snapshot.status);
		const version = ++revision;
		needsRead = true;
		reading = Promise.resolve().then(async () => {
			try {
				const res = await request("/api/stt/status");
				if (!res.ok) throw new Error();
				const status = parse(await res.json());
				if (version !== revision) return getStatus();
				needsRead = false;
				publish({ status, error: null });
				return status;
			} catch {
				if (version !== revision) return getStatus();
				publish({ error: LOAD_ERROR });
				throw new Error(LOAD_ERROR);
			} finally {
				if (version === revision) reading = null;
			}
		});
		return reading;
	}

	async function getStatus(): Promise<SttStatus> {
		for (;;) {
			if (reading) await reading;
			else if (needsRead || !snapshot.status) await load();
			else return snapshot.status;
		}
	}

	return {
		load, getStatus,
		getSnapshot: () => snapshot,
		getServerSnapshot: () => INITIAL,
		subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
	};
}

const store = createDictationStatusStore((...args) => fetch(...args));
let readers = 0;
let stopSignals: (() => void) | undefined;

/** The Keys-section deep-link target for the Dictation endpoint editor —
 *  the synthetic row id the settings surface unfolds on arrival (task 5.1).
 *  Defined here (not in dictation.tsx) so the settings surface can import it
 *  without a cycle through the settings dialog. */
export const DICTATION_ENDPOINT_ROW = "dictation-endpoint";

/** The client-authored honest lines for the missing kinds (task 4.4) —
 *  short truth, not the route's dev-speak prose. The idle control shows
 *  these on a refused start and deep-links by kind. The Deepgram line stays
 *  in dictation.tsx (the zero-keys wave's seam); the endpoint lines live
 *  beside the kinds they answer. */
export const DICTATION_ENDPOINT_MISSING = "Dictation needs an endpoint";
export const DICTATION_ENDPOINT_KEY = "The dictation endpoint needs its API key";

/** Map the status route's machine-readable missing kind to the client line
 *  (the route's reason is server-authored prose, not a UI label). Pure. */
export function missingSttLine(missing: SttStatus["missing"]): string {
	if (missing === "endpoint") return DICTATION_ENDPOINT_MISSING;
	if (missing === "endpoint-key") return DICTATION_ENDPOINT_KEY;
	return "Dictation needs a Deepgram key";
}

function subscribe(listener: () => void) {
	const off = store.subscribe(listener);
	if (readers++ === 0) {
		stopSignals = onSettingsSaved((section) => {
			// Keys AND the dictation section both move the resolution: a saved
			// Deepgram key or endpoint must be live on the next run.
			if (section === "dictation" || section === "keys") void store.load(true).catch(() => {});
		});
		// The resolution lives for the window, not the page — same caching
		// contract as the language preference. Navigation never adds a
		// network failure point.
		void store.getStatus().catch(() => {});
	}
	return () => { off(); if (--readers === 0) { stopSignals?.(); stopSignals = undefined; } };
}

export function useDictationStatus() {
	const snapshot = useSyncExternalStore(subscribe, store.getSnapshot, store.getServerSnapshot);
	return { ...snapshot, load: store.load, getStatus: store.getStatus };
}
