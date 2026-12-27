import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { logIfEnabled } from "../debug-log.js";
import { renderMemoryMap } from "../memory/index-render.js";
import { checkAnergy, type AnergyReport } from "../memory/anergy.js";
import { listStrats, listTopics, parseDeaths, parseFrontMatter, readDeaths, readJourney, readState } from "../memory/paths.js";
import type { Runtime } from "../runtime.js";
import {
	ackedChunkBoundaryIndices,
	buildCompactionProjection,
	buildLineMeta,
	deriveProvenance,
	entryIndexById,
	entryIndexForId,
	extractOpenLoops,
	foldLedger,
	isSourceEntry,
	isValidCutPoint,
	latestAckedCoverageIndex,
	latestAckedCoverageMarkerId,
	poolTokens,
	rawTokensAfterIndex,
	renderSummaryV2,
	type Entry,
	type FoldedLedger,
	type Gap,
	type LineMeta,
	type ScoredLine,
	type StateDoc,
} from "../ledger/index.js";
import { estimateStringTokens } from "../tokens.js";
import type { Topic } from "../memory/paths.js";
import { evaluateConsolidatorTrigger } from "./consolidator-trigger.js";
import { effectiveWatermarkId, evaluateObserverTriggers, pumpWorkerQueue } from "./observer-trigger.js";

/** First source entry after `boundaryIndex` that is a valid cut point, or undefined. */
function firstKeptAfterBoundary(branch: Entry[], boundaryIndex: number): Entry | undefined {
	for (let i = boundaryIndex + 1; i < branch.length; i++) {
		if (!isSourceEntry(branch[i])) continue;
		return isValidCutPoint(branch[i]) ? branch[i] : undefined;
	}
	return undefined;
}

/**
 * Snap pi's proposed `firstKeptEntryId` to a FLUSH-ACKED observation chunk boundary so
 * the verbatim tail starts exactly where an acknowledged chunk ends — no chunk straddles
 * the cutoff, and (P3.2 gate, §2.4) no unflushed chunk can be evicted: boundaries without
 * a recorded/gap commit covering them are ineligible. Among eligible boundaries whose next
 * entry is a valid cut point, pick the one whose resulting tail is closest to `tailTokens`.
 * Falls back to pi's proposed cutoff ONLY when no acked boundary qualifies.
 */
export function snapCutoff(
	branch: Entry[],
	proposedFirstKeptId: string,
	tailTokens: number,
	maxTailTokens?: number,
): { firstKeptId: string; tail: number | undefined } {
	const boundaries = ackedChunkBoundaryIndices(branch);
	let bestId: string | undefined;
	let bestTail: number | undefined;
	let bestDelta = Number.POSITIVE_INFINITY;

	for (const boundaryIndex of boundaries) {
		const firstKept = firstKeptAfterBoundary(branch, boundaryIndex);
		if (!firstKept) continue;
		const tail = rawTokensAfterIndex(branch, boundaryIndex);
		if (maxTailTokens !== undefined && tail > maxTailTokens) continue;
		const delta = Math.abs(tail - tailTokens);
		if (delta < bestDelta) {
			bestDelta = delta;
			bestId = firstKept.id;
			bestTail = tail;
		}
	}

	return bestId ? { firstKeptId: bestId, tail: bestTail } : { firstKeptId: proposedFirstKeptId, tail: undefined };
}

export function snapFirstKeptEntryId(
	branch: Entry[],
	proposedFirstKeptId: string,
	tailTokens: number,
	maxTailTokens?: number,
): string {
	return snapCutoff(branch, proposedFirstKeptId, tailTokens, maxTailTokens).firstKeptId;
}

/**
 * When fallback or overflow eviction skips unobserved source entries strictly before
 * `snappedFirstKeptId`, synthesize a give-up Gap so `renderSummaryV2` emits an
 * `UNOBSERVED WINDOW` marker instead of silently dropping history.
 */
export function buildFallbackUnobservedGap(branch: Entry[], snappedFirstKeptId: string): Gap | undefined {
	const cutoffIdx = entryIndexForId(branch, snappedFirstKeptId);
	if (cutoffIdx <= 0) return undefined;
	const ackedIdx = latestAckedCoverageIndex(branch);
	const ackedId = latestAckedCoverageMarkerId(branch);
	let lastUnobservedId: string | undefined;
	for (let i = Math.max(0, ackedIdx + 1); i < cutoffIdx; i++) {
		const entry = branch[i];
		if (entry && isSourceEntry(entry)) lastUnobservedId = entry.id;
	}
	if (!lastUnobservedId) return undefined;
	return {
		...(ackedId !== undefined ? { afterEntryId: ackedId } : {}),
		coversUpToId: lastUnobservedId,
		attempts: 2,
		lastError: "unobserved history evicted before cutoff",
	};
}

function isAborted(signal: AbortSignal | undefined): boolean {
	return Boolean(signal?.aborted);
}

function raceWithAbort(promise: Promise<void>, signal: AbortSignal | undefined): Promise<boolean> {
	if (!signal) return promise.then(() => false);
	if (signal.aborted) return Promise.resolve(true);
	return new Promise<boolean>((resolvePromise) => {
		const onAbort = () => resolvePromise(true);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolvePromise(false);
			},
			() => {
				signal.removeEventListener("abort", onAbort);
				resolvePromise(false);
			},
		);
	});
}

function abortActiveWorkers(runtime: Runtime): void {
	for (const { controller } of runtime.observersInFlight.values()) {
		controller.abort();
	}
	runtime.consolidatorController?.abort();
}

/**
 * Fast-path test: can compaction skip waiting for in-flight observers entirely?
 *
 * The wait exists so just-committed observations are folded before rendering. But an observer
 * only affects the rendered block if its chunk's `coversUpToId` lands at-or-before the cutoff
 * (the projection includes an `om.observations.recorded` entry iff its coverage index is
 * `< index(firstKeptId)` — see `buildCompactionProjection`'s `beforeEntry` boundary). Observers
 * working a chunk in the verbatim tail are excluded regardless, so waiting for them is dead time.
 *
 * Two conditions must hold for a truly no-op skip (identical block AND identical cutoff):
 *  1. No in-flight observer has `coversUpToId` strictly before the cutoff entry (none can enter
 *     the projection). Unresolved ids are treated conservatively as "before" → wait.
 *  2. The snapped cutoff's tail is already `<= tailTokens`. Then committing the (tail-region)
 *     skipped observers can only produce SMALLER tails (further from target), so the snap is
 *     provably stable. If the tail is `> tailTokens` (nothing committed near the tip), a
 *     just-committed tail boundary could become a better snap target — so we wait, which also
 *     yields a tighter tail.
 */
export function canSkipObserverWait(
	branch: Entry[],
	snappedFirstKeptId: string,
	snappedTail: number | undefined,
	tailTokens: number,
	observersInFlight: Iterable<{ coversUpToId: string }>,
): boolean {
	// Condition 2: snap is only stable under skipped observers when its tail is already <= target.
	if (snappedTail === undefined || snappedTail > tailTokens) return false;

	const indexes = entryIndexById(branch);
	const cutoffIndex = indexes.get(snappedFirstKeptId);
	if (cutoffIndex === undefined) return false; // can't reason about the boundary → wait

	// Condition 1: every in-flight observer must cover a chunk that ends at-or-after the cutoff.
	for (const { coversUpToId } of observersInFlight) {
		const idx = indexes.get(coversUpToId);
		if (idx === undefined || idx < cutoffIndex) return false;
	}
	return true;
}

/**
 * P2.3 — per-observation LineMeta for the section [6] knapsack, derived with zero
 * persisted state. An observation enters the map only when it carries full v2
 * metadata (kind + a sourceEntryId resolving in this branch); renderSummaryV2
 * treats ANY missing entry as the L6 trigger and renders the whole pack
 * chronologically — never a half-packed hybrid. Provenance is re-derived at the
 * boundary from the anchored source entry (L1): the class depends only on that
 * entry's role, so a one-entry slice is exact.
 */
export function buildPackMeta(branch: Entry[], folded: FoldedLedger): Map<string, LineMeta> {
	const byId = new Map(branch.map((entry) => [entry.id, entry]));
	const meta = new Map<string, LineMeta>();
	for (const observation of folded.observations) {
		if (!observation.kind || !observation.sourceEntryId) continue;
		const source = byId.get(observation.sourceEntryId);
		if (!source) continue;
		const { provenance } = deriveProvenance([source], observation.timestamp);
		meta.set(observation.timestamp, buildLineMeta(folded, observation, provenance));
	}
	return meta;
}

/**
 * P2.5 — §2.6 query cap: the last user instruction is bounded before it reaches the
 * renderer (a 200k-token pasted log must not become the query).
 */
export const QUERY_MAX_CHARS = 2_000;

function entryText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Array<{ type?: string; text?: string }>)
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n");
}

/**
 * P2.5 — §2.6 query: the LAST user/custom_message content on the branch, newest
 * first so the freshest instruction wins. Hidden `om.*` synthetic messages (the
 * compaction resume prompt, bridges) are skipped — they are the system's own
 * voice, not the user's current ask. Bounded to `QUERY_MAX_CHARS`.
 */
export function lastUserQuery(branch: Entry[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!entry) continue;
		if (entry.type === "custom_message") {
			if (typeof entry.customType === "string" && entry.customType.startsWith("om.")) continue;
			const text = entryText(entry.content);
			if (text.trim()) return text.slice(0, QUERY_MAX_CHARS);
			continue;
		}
		if (entry.type === "message" && entry.message) {
			const message = entry.message as { role?: string; content?: unknown };
			if (message.role !== "user") continue;
			const text = entryText(message.content);
			if (text.trim()) return text.slice(0, QUERY_MAX_CHARS);
		}
	}
	return undefined;
}

const TOPIC_EXCERPT_MAX_CHARS = 360;

function extractStateSection(stateBody: string, heading: string): string | undefined {
	const lines = stateBody.split("\n");
	let start = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trimStart().startsWith(heading)) {
			start = i + 1;
			break;
		}
	}
	if (start < 0) return undefined;
	const body: string[] = [];
	for (let i = start; i < lines.length; i++) {
		if (lines[i].startsWith("## ")) break;
		body.push(lines[i]);
	}
	const joined = body.join("\n").trim();
	return joined.length > 0 ? joined : undefined;
}

/**
 * §2.6 compaction query: segment-budgeted combination of optional `customInstructions`,
 * up to the last 3 non-`om.*` user/custom messages, `## Next`, and `## Open loops` from
 * `STATE.md`, capped to `QUERY_MAX_CHARS`.
 */
export function buildCompactionQuery(
	branch: Entry[],
	state?: StateDoc,
	customInstructions?: string,
): string | undefined {
	const recentMessages: string[] = [];
	for (let i = branch.length - 1; i >= 0 && recentMessages.length < 3; i--) {
		const entry = branch[i];
		if (!entry) continue;
		if (entry.type === "custom_message") {
			if (typeof entry.customType === "string" && entry.customType.startsWith("om.")) continue;
			const text = entryText(entry.content).trim();
			if (text) recentMessages.push(text);
			continue;
		}
		if (entry.type === "message" && entry.message) {
			const message = entry.message as { role?: string; content?: unknown };
			if (message.role !== "user") continue;
			const text = entryText(message.content).trim();
			if (text) recentMessages.push(text);
		}
	}

	const parts: string[] = [];
	const trimmedCustom = customInstructions?.trim() ?? "";
	const hasCustom = trimmedCustom.length > 0;
	if (hasCustom) parts.push(trimmedCustom.slice(0, 300));
	if (recentMessages.length > 0) parts.push(recentMessages[0].slice(0, hasCustom ? 800 : 900));
	if (state?.body) {
		const next = extractStateSection(state.body, "## Next");
		if (next) parts.push(next.slice(0, 450));
		const openLoops = extractOpenLoops(state.body);
		if (openLoops) parts.push(openLoops.slice(0, 350));
	}

	let used = parts.join("\n").length;
	for (const older of recentMessages.slice(1)) {
		const sep = parts.length > 0 ? 1 : 0;
		const remaining = QUERY_MAX_CHARS - used - sep;
		if (remaining <= 0) break;
		const chunk = older.slice(0, remaining);
		if (!chunk) break;
		parts.push(chunk);
		used += sep + chunk.length;
	}

	const joined = parts.join("\n").trim();
	return joined ? joined.slice(0, QUERY_MAX_CHARS) : undefined;
}

function extractTopicExcerpts(body: string): Array<{ heading?: string; excerpt: string }> {
	const trimmed = body.trim();
	if (!trimmed) return [];

	const collapse = (text: string): string => {
		const collapsed = text.replace(/\s+/g, " ").trim();
		if (!collapsed) return "";
		return collapsed.length > TOPIC_EXCERPT_MAX_CHARS
			? `${collapsed.slice(0, TOPIC_EXCERPT_MAX_CHARS - 1)}…`
			: collapsed;
	};

	if (/^## /m.test(trimmed)) {
		const sections: Array<{ heading?: string; excerpt: string }> = [];
		let currentHeading: string | undefined;
		let buffer: string[] = [];
		const flush = (): void => {
			const excerpt = collapse(buffer.join("\n"));
			if (excerpt) sections.push({ heading: currentHeading, excerpt });
			buffer = [];
		};
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("## ")) {
				flush();
				currentHeading = line.slice(3).trim() || undefined;
			} else {
				buffer.push(line);
			}
		}
		flush();
		return sections;
	}

	return trimmed
		.split(/\n\s*\n/)
		.map((para) => ({ excerpt: collapse(para) }))
		.filter((item) => item.excerpt.length > 0);
}

/**
 * P2.5 — §2.6 candidate pool: topic summaries + (when `memoryRoot` is supplied) non-anergic
 * topic body excerpts, falling back to STATE lines when no topic files exist or in legacy
 * 2-arg calls. Built HERE so the renderer stays pure (all IO at the boundary).
 */
export function buildRelevantCandidates(
	state: StateDoc | undefined,
	topics: Topic[],
	memoryRoot?: string,
	anergy?: AnergyReport,
): ScoredLine[] {
	const syntheticMeta = (text: string): LineMeta => ({
		kind: "event",
		provenance: "model-distilled",
		supersessionCount: 0,
		ageCompactions: 0,
		tokenCount: estimateStringTokens(text),
	});
	const candidates: ScoredLine[] = [];
	const includeStateLines = memoryRoot === undefined || topics.length === 0;
	if (includeStateLines && state) {
		state.body.split("\n").forEach((line, index) => {
			const text = line.trim();
			if (!text) return;
			candidates.push({ id: `state:${index}`, text, meta: syntheticMeta(text) });
		});
	}
	const hasMemoryDir = memoryRoot !== undefined && existsSync(memoryRoot);
	for (const topic of topics) {
		if (memoryRoot !== undefined && (anergy?.get(topic.filename)?.length ?? 0) > 0) continue;
		if (topic.summary) {
			candidates.push({ id: `topic:${topic.path}`, text: topic.summary, meta: syntheticMeta(topic.summary) });
		}
		if (hasMemoryDir && memoryRoot) {
			try {
				const raw = readFileSync(join(memoryRoot, topic.filename), "utf-8");
				const { body } = parseFrontMatter(raw);
				const sections = extractTopicExcerpts(body);
				sections.forEach(({ heading, excerpt }, idx) => {
					const text = `[${topic.filename}${heading ? `#${heading}` : ""}] ${excerpt}`;
					candidates.push({
						id: `topic-body:${topic.path}#${idx}`,
						text,
						meta: syntheticMeta(text),
					});
				});
			} catch {
				// Topic file vanished or unreadable: skip body excerpts gracefully.
			}
		}
	}
	return candidates;
}

export function registerCompactionHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("session_before_compact", async (event: any, ctx: any) => {
		if (!runtime.enabled || runtime.config.passive) return undefined;

		const signal: AbortSignal | undefined = event.signal;
		const isOverflow = event.reason === "overflow";
		if (isAborted(signal)) {
			abortActiveWorkers(runtime);
			return { cancel: true };
		}

		const hasUI = ctx.hasUI;
		if (runtime.compactHookInFlight) {
			if (hasUI) ctx.ui.notify("om: another compaction is already in progress; cancelling duplicate", "warning");
			return { cancel: true };
		}

		runtime.compactHookInFlight = true;
		// S2: the barrier spans this whole hook — observers settle, then (if the pool is due) the
		// consolidator runs, then the render. Observer dispatch yields for its whole duration.
		runtime.compactionBarrier = true;
		const barrierAt = Date.now();
		const onAbort = () => abortActiveWorkers(runtime);
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			runtime.ensureConfig(ctx.cwd);
			const tailTokens = runtime.config.tailTokens;
			const maxTailTokens = Math.max(tailTokens * 2, Math.floor(runtime.config.compactAtContextTokens * 0.4));
			const { firstKeptEntryId, tokensBefore } = event.preparation;

			const computeSnap = (currentBranch: Entry[]): { firstKeptId: string; tail: number | undefined } => {
				const snappedResult = snapCutoff(currentBranch, firstKeptEntryId, tailTokens, maxTailTokens);
				if (isOverflow && snappedResult.tail !== undefined) {
					const proposedIdx = entryIndexForId(currentBranch, firstKeptEntryId);
					const proposedTail = proposedIdx >= 0 ? rawTokensAfterIndex(currentBranch, proposedIdx - 1) : undefined;
					if (snappedResult.tail > maxTailTokens || (proposedTail !== undefined && snappedResult.tail > proposedTail)) {
						return { firstKeptId: firstKeptEntryId, tail: undefined };
					}
				}
				return snappedResult;
			};

			// Compute the snap from the CURRENT (pre-wait) branch. The snap only reads committed
			// chunk boundaries (fixed at hook entry), so this is safe to do before any wait and lets
			// us decide whether the wait is needed at all.
			let branch = (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? (event.branchEntries as Entry[]);
			let snap = computeSnap(branch);

			// R5 fast path: skip the wait on overflow recovery, or when no in-flight observer can
			// affect this compaction (its chunk lands in the verbatim tail and the snap is stable) —
			// but NEVER while a consolidation is in flight (unless overflow): its staged generation
			// has not been promoted yet, so the durable files this render reads are still mid-update.
			const skip =
				isOverflow ||
				(!runtime.consolidatorInFlight &&
					canSkipObserverWait(branch, snap.firstKeptId, snap.tail, tailTokens, runtime.observersInFlight.values()));
			runtime.lastCompactionObserverWait = skip ? "skipped" : "waited";
			if (!skip) {
				if (hasUI) {
					ctx.ui.notify(
						runtime.consolidatorInFlight
							? "om: waiting for in-flight observers and the running consolidation before folding…"
							: "om: waiting for in-flight observers before folding…",
						"info",
					);
				}
				if (await raceWithAbort(runtime.whenWorkersIdle(), signal)) return { cancel: true };
				branch = (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? (event.branchEntries as Entry[]);
				snap = computeSnap(branch);
			}

			// Drain full unobserved chunks before the tailTokens region prior to consolidation/snap.
			// Use the exact midpoint stop threshold so barrier drains never produce a boundary that
			// snapCutoff would immediately discard. Skipped on overflow recovery.
			const remainingUnobserved = (): number => {
				const wmId = effectiveWatermarkId(runtime, branch);
				return rawTokensAfterIndex(branch, entryIndexForId(branch, wmId));
			};
			const drainStopTokens = tailTokens + Math.floor(runtime.config.chunkTokens / 2);
			if (!isOverflow) {
				while (
					!runtime.pipelinePaused &&
					(runtime.failedSlices.length > 0 || remainingUnobserved() > drainStopTokens)
				) {
					if (isAborted(signal)) return { cancel: true };
					evaluateObserverTriggers(pi, runtime, ctx, {
						allowDuringBarrier: true,
						stopAtTailTokens: drainStopTokens,
					});
					if (runtime.observersInFlight.size === 0) break;
					if (await raceWithAbort(runtime.whenObserversIdle(), signal)) return { cancel: true };
					branch = (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? (event.branchEntries as Entry[]);
					snap = computeSnap(branch);
				}
			}

			// S2: the barrier DRIVES the consolidator — waiting alone would deadlock, because the
			// dispatcher runs on turn_end/agent_start and pi is blocked in this hook until it returns.
			// The pool clock alone decides whether one is due (a manual /om:compact still gets settled
			// observers, just without forcing a consolidation). Skipped on overflow recovery.
			const observerWaitMs = Date.now() - barrierAt;
			let consolidationMs: number | undefined;
			const poolIsDue = (): boolean =>
				poolTokens(foldLedger(branch).activeObservations) >= runtime.config.consolidateAtPoolTokens;
			// A consolidation rewrote the durable files (and drained the pool): re-read the branch so the
			// snap + projection render the post-consolidation state.
			const resnap = (): void => {
				branch = (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? (event.branchEntries as Entry[]);
				snap = computeSnap(branch);
			};
			if (!isOverflow && poolIsDue()) {
				const consolidationAt = Date.now();
				// `allowDuringBarrier`: this hook IS the barrier and owns the ordering; background pumps
				// (which honour the barrier) must never start a second staged run in the await gap below.
				evaluateConsolidatorTrigger(pi, runtime, ctx, { allowDuringBarrier: true });
				if (await raceWithAbort(runtime.whenConsolidatorIdle(), signal)) return { cancel: true };
				resnap();

				// #11 (owner decision): a consolidation that FAILED while this barrier was pending earns
				// exactly ONE retry, and the render happens whatever the outcome — a worker failure must
				// never cost the user the compaction that is already in flight. A failure on the BACKGROUND
				// path is the opposite: no retry, no compaction (the batch just stays re-foldable).
				// Bounded by construction: a single `if` — never a loop — and skipped entirely while the
				// pipeline is paused, because the trigger would no-op and the notice would lie
				// (manual recovery lives in /om:consolidate and /om:observer).
				if (!runtime.pipelinePaused && runtime.lastConsolidation?.ok === false && poolIsDue()) {
					if (isAborted(signal)) return { cancel: true };
					if (hasUI) ctx.ui.notify("om: consolidation failed — retrying once before folding…", "warning");
					runtime.lastConsolidation = undefined; // the retry's own outcome is what the reads below see
					evaluateConsolidatorTrigger(pi, runtime, ctx, { allowDuringBarrier: true });
					if (await raceWithAbort(runtime.whenConsolidatorIdle(), signal)) return { cancel: true };
					resnap();
				}
				consolidationMs = Date.now() - consolidationAt;
			}
			if (isAborted(signal)) return { cancel: true };
			runtime.lastBarrier = {
				at: barrierAt,
				observerWaitMs,
				consolidationMs,
				// S6 (audit N2): only a consolidation of THIS barrier has a promote outcome to report —
				// otherwise /om:status would show the result of some earlier run.
				promote: consolidationMs === undefined ? undefined : runtime.lastPromote,
			};
			logIfEnabled(runtime.config.debugLog, "compaction.barrier", {
				observerWaitMs,
				consolidationMs: consolidationMs ?? null,
				promote: runtime.lastPromote ?? null,
			});

			const snapped = snap.firstKeptId;
			logIfEnabled(runtime.config.debugLog, "compaction.snap", {
				firstKeptId: snapped,
				tail: snap.tail,
				observerWait: runtime.lastCompactionObserverWait,
				tokensBefore,
			});
			const projection = buildCompactionProjection(branch, snapped);
			// Phase B: render the long-term tier live from disk, regenerated each compaction
			// (throwaway projections — cannot decay). STATE is the forward-looking task state
			// (P1.5), JOURNEY the descriptive arc, the map the topic-file index.
			const state = readState(runtime.memoryRoot);
			const journey = readJourney(runtime.memoryRoot);
			// Anergy: model-free memory-vs-repo drift check, recomputed per render and never
			// persisted. On-disk topic files stay untouched — only this injected map flags drift.
			const topics = listTopics(runtime.memoryRoot);
			const projectCwd = resolve(runtime.memoryRoot, "..", "..");
			const anergy = checkAnergy(topics, projectCwd, projection.observations);
			// P4.1: DEATHS.md lines join section [4]; `(verify:)` failures demote to a
			// possibly-revived stub (L11 — render never touches the file itself).
			const deathBody = readDeaths(runtime.memoryRoot);
			const deaths = deathBody ? { entries: parseDeaths(deathBody), projectCwd } : undefined;
			const map = renderMemoryMap(topics, anergy, deaths);
			// §2.3 block layout via renderSummaryV2 (P2.3: knapsack-packed, L6 fallback).
			// Supersession pairs come from the FULL-branch fold: belief units only pair
			// entries that are both present in the projection, so a winner outside the
			// cutoff degrades the loser to a plain line instead of stranding it (L4-safe).
			// P2.5: §2.6 relevance — query + candidates captured here (render stays pure).
			const folded = foldLedger(branch);
			const fallbackGap = buildFallbackUnobservedGap(branch, snapped);
			const gaps =
				fallbackGap && !folded.gaps.some((g) => g.coversUpToId === fallbackGap.coversUpToId && g.attempts >= 2)
					? [...folded.gaps, fallbackGap]
					: folded.gaps;
			const observationMeta = buildPackMeta(branch, folded);
			const customInstructions =
				typeof event.customInstructions === "string" ? event.customInstructions : undefined;
			const query = buildCompactionQuery(branch, state, customInstructions);
			const candidates = buildRelevantCandidates(state, topics, runtime.memoryRoot || undefined, anergy);
			const { summary, packExplain } = renderSummaryV2({
				state,
				journey,
				map,
				query,
				candidates,
				observations: projection.observations,
				supersessions: folded.supersessions,
				// P3.1: gap entries feed the [8] UNOBSERVED WINDOW markers (attempts:2)
				// and stay silent for attempts:0 (§2.4). End-to-end wiring — without this
				// line the markers are unreachable from the production render path.
				gaps,
				observationMeta,
				budget: runtime.config.renderBudgetTokens,
				topK: runtime.config.relevantTopK,
				strats: listStrats(runtime.memoryRoot),
				openLoops: state ? extractOpenLoops(state.body) : undefined,
			});
			// P5.2: derive the pack counts once — the debugLog event AND the details.render
			// stamp read the same numbers (the stamp is what /om:status surfaces later).
			const packedCount = packExplain.lines.filter((line) => line.admitted).length;
			const evictedCount = packExplain.lines.length - packedCount;
			logIfEnabled(runtime.config.debugLog, "render.pack", {
				fallback: packExplain.fallback,
				admitted: packedCount,
				evicted: evictedCount,
				lines: packExplain.lines,
			});

			return {
				compaction: {
					summary,
					firstKeptEntryId: snapped,
					tokensBefore,
					// P5.2 stamp: packed/evicted ride into the compaction entry's details so
					// /om:status can read them from durable state (no new persistence).
					details: {
						...projection.details,
						render: { packed: packedCount, evicted: evictedCount },
					},
				},
			};
		} finally {
			signal?.removeEventListener("abort", onAbort);
			runtime.compactionBarrier = false;
			runtime.compactHookInFlight = false;
			// S2 (audit N5): observers yielded for the whole barrier. Re-drive the queue now that it is
			// closed instead of leaving the backlog to wait for the next turn_end/agent_start.
			if (!isAborted(signal)) pumpWorkerQueue(pi, runtime, ctx);
		}
	});
}
