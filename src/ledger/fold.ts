import {
	isObservationsDroppedData,
	isObservationsGapData,
	isObservationsRecordedData,
	isObservationsSupersededData,
	OM_OBSERVATIONS_DROPPED,
	OM_OBSERVATIONS_GAP,
	OM_OBSERVATIONS_RECORDED,
	OM_OBSERVATIONS_SUPERSEDED,
	type Entry,
	type Gap,
	type Observation,
} from "./types.js";

export type FoldLedgerOptions = {
	/** Fold entries from branch root through this entry id, inclusive. Omit to fold through branch tip. */
	upToEntryId?: string;
};

export type FoldedLedger = {
	/** Every first-valid observation record through the fold boundary, including dropped ones. */
	observations: Observation[];
	/** Observations not tombstoned by a folded drop entry — the live injected buffer. */
	activeObservations: Observation[];
	/** Tombstoned observation timestamps, including ids with no corresponding folded observation. */
	droppedObservationTimestamps: Set<string>;
	/** First-valid observation records by timestamp (id), including dropped ones. */
	observationsByTimestamp: Map<string, Observation>;
	/**
	 * P1.3 — superseded-at map (losing timestamp → winning timestamp), first-valid-record-wins
	 * keyed by the losing side, matching observation fold semantics. The losing fact is never
	 * removed (L4); this map only says which fact supersedes it.
	 */
	supersessions: Map<string, string>;
	/**
	 * P2.2 — per observation timestamp: how many `compaction` entries are newer than the
	 * `om.observations.recorded` entry that FIRST covered it (first-valid-record-wins,
	 * mirroring `observationsByTimestamp`). Derived during the fold — zero persisted state
	 * (plan §3 P2.2). Consumed by `buildLineMeta` for the staleness factor of `scoreLine`.
	 */
	observationAgeCompactions: Map<string, number>;
	/**
	 * P3.1 (§2.4) — valid gap entries in branch order (chronological by entry position),
	 * branch-local like every other fold surface (rolls back under /tree). `attempts: 0`
	 * = acked-empty (silent in render); `attempts >= 2` = UNOBSERVED WINDOW renderer.
	 */
	gaps: Gap[];
};

function foldEndIndex(entries: Entry[], upToEntryId: string | undefined): number {
	if (!upToEntryId) return entries.length - 1;
	const idx = entries.findIndex((entry) => entry.id === upToEntryId);
	return idx === -1 ? entries.length - 1 : idx;
}

function isCustomEntry(entry: Entry, customType: string): boolean {
	return entry.type === "custom" && entry.customType === customType;
}

/**
 * Fold valid memory ledger entries from the branch root through the target entry.
 *
 * Unknown custom entries, invalid data, and compaction details are ignored. Observations
 * use first-valid-record-wins semantics keyed by their timestamp-id. Drops are tombstones
 * and are retained even when the dropped timestamp is unknown at fold time. Because the
 * fold is over the supplied branch path, short-term memory rolls back natively under `/tree`.
 *
 * Branch-switch isolation for dangling `coversUpToId` values is intentionally enforced at the
 * source (`session_tree` state reset + `projection.ts`'s `isCoveredAtOrBefore` filter) rather
 * than inside `foldLedger`, because unit fixtures omit source entries for synthetic
 * `OM_OBSERVATIONS_RECORDED` records.
 */
export function foldLedger(entries: Entry[], options: FoldLedgerOptions = {}): FoldedLedger {
	const observationsByTimestamp = new Map<string, Observation>();
	const droppedObservationTimestamps = new Set<string>();
	const supersessions = new Map<string, string>();
	const coveringIndexByTimestamp = new Map<string, number>();
	const compactionIndices: number[] = [];
	const gaps: Gap[] = [];
	const endIdx = foldEndIndex(entries, options.upToEntryId);

	for (let i = 0; i <= endIdx; i++) {
		const entry = entries[i];
		if (!entry) continue;

		if (entry.type === "compaction") compactionIndices.push(i);

		if (isCustomEntry(entry, OM_OBSERVATIONS_RECORDED)) {
			if (!isObservationsRecordedData(entry.data)) continue;
			for (const observation of entry.data.observations) {
				if (!observationsByTimestamp.has(observation.timestamp)) {
					observationsByTimestamp.set(observation.timestamp, observation);
					// First record wins → its index is this line's covering entry (P2.2).
					coveringIndexByTimestamp.set(observation.timestamp, i);
				}
			}
			continue;
		}

		if (isCustomEntry(entry, OM_OBSERVATIONS_DROPPED)) {
			if (!isObservationsDroppedData(entry.data)) continue;
			for (const timestamp of entry.data.observationTimestamps) {
				droppedObservationTimestamps.add(timestamp);
			}
			continue;
		}

		if (isCustomEntry(entry, OM_OBSERVATIONS_GAP)) {
			if (!isObservationsGapData(entry.data)) continue;
			gaps.push(entry.data);
			continue;
		}

		if (isCustomEntry(entry, OM_OBSERVATIONS_SUPERSEDED)) {
			if (!isObservationsSupersededData(entry.data)) continue;
			for (const pair of entry.data.pairs) {
				// First-valid-record-wins on the losing side, mirroring observation folds.
				if (!supersessions.has(pair.oldTimestamp)) {
					supersessions.set(pair.oldTimestamp, pair.newTimestamp);
				}
			}
		}
	}

	const observations = Array.from(observationsByTimestamp.values());
	const activeObservations = observations.filter(
		(observation) => !droppedObservationTimestamps.has(observation.timestamp),
	);

	// P2.2: age = compaction entries strictly newer than the covering recorded entry.
	const observationAgeCompactions = new Map<string, number>();
	for (const [timestamp, coveringIndex] of coveringIndexByTimestamp) {
		let age = 0;
		for (const compactionIndex of compactionIndices) {
			if (compactionIndex > coveringIndex) age++;
		}
		observationAgeCompactions.set(timestamp, age);
	}

	return {
		observations,
		activeObservations,
		droppedObservationTimestamps,
		observationsByTimestamp,
		supersessions,
		observationAgeCompactions,
		gaps,
	};
}
