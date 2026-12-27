# Pi Observational Memory: v4 Optimization Plan

- **Date:** 2026-12-28
- **Status:** Draft / Ready for Execution (plan only; no implementation started yet)
- **Target Repo:** `/home/yusuf/.pi/agent/packages/pi-observational-memory`
- **Source:** 3-panelist Council deliberation (`architect`, `adversary`, `specialist`; 0 `BLOCKER_SPLIT`, Hybrid Crossover consensus)

---

## 1. Core Invariants (Must Not Break)

Every change in this plan MUST preserve all four architectural invariants:

1. **Zero-LLM deterministic render:** `renderSummaryV2` uses zero LLM calls, zero clock/randomness, and produces byte-identical output for identical durable state.
2. **Cache-safe compaction-only injection:** No per-turn prompt injection that busts the main model's prompt cache.
3. **Strictly sequential worker pipeline:** At most one worker subprocess (`observer` or `consolidator`) runs at a time, with staged generational hardlink promotion (`.memory/<sid>.g<N>`).
4. **Pure core & branch-local short-term ledger:** `src/ledger/*` and `src/memory/*` remain pure TypeScript (zero `pi` imports); `/tree` rolls back short-term observations while `om.cost` remains monotonic across branches.

---

## 2. Explicit Non-Goals / Leave Alone (YAGNI)

Do NOT implement any of the following in this plan:

- Vector DB, embeddings, or LLM reranker / LLM supersession judge.
- Per-turn RAG/memory injection or parallel observer execution (`serialWorkers` stays forced `true`).
- Persisted `LineMeta` or persisted anergy state (keep derived/ephemeral per render).
- Two-pass `[5]->[6]` budget repack (Stage 2 proved it circular for negligible gain).
- Rewriting `SUPERSESSION_DECAY` semantics on terminal winners (`supersessionCount === 0` on winners is intentional because losers are bundled inside the winner's `BeliefUnit`).
- Changing the generational `.g<N>` hardlink staging architecture itself.

---

## 3. Execution Roadmap (Ordered by Priority & Dependency)

Work strictly in phase order. Mark each item complete only after its unit/regression tests pass.

### Phase P0: Data Integrity, Anti-Hang & Compaction Reliability

#### [ ] P0.1 `/tree` Branch-Switch Isolation
- **Files:** `src/index.ts`, optional check in `src/ledger/fold.ts`
- **Problem:** `src/index.ts` has no `session_tree` listener. Navigating branches via `/tree` while an observer/consolidator is in flight allows the finishing worker to commit observations referencing a foreign `coversUpToId` onto the newly active branch.
- **Implementation:**
  1. Register `pi.on("session_tree", (_event, ctx) => ...)` in `src/index.ts`:
     - Increment `runtime.generation += 1` (silently invalidates in-flight worker completions).
     - Call `runtime.abortAllWorkers()`.
     - Clear `runtime.dispatchedCoversUpToId = undefined`, `runtime.failedSlices = []`, `runtime.sliceAttemptCounts.clear()`.
     - Re-read `OM_ENABLED` from `ctx.sessionManager.getBranch()` and sync `runtime.enabled` + `attachIfEnabled(ctx)` (and resolve `runtime.memoryRoot` if now enabled).
     - Refresh footer gauges and session cost (`refreshFooterGauges`, `refreshCost`).
  2. **Decision threshold for `src/ledger/fold.ts`:** Check all tests in `tests/` for synthetic fixtures whose `OM_OBSERVATIONS_RECORDED.coversUpToId` has no matching source entry in `entries`.
     - If zero (or trivially fixable) fixtures depend on dangling `coversUpToId`, also guard `foldLedger` to ignore recorded entries whose `coversUpToId` is absent from the folded branch (when source entries exist).
     - Otherwise, rely on `session_tree` prevention at the source plus `projection.ts`'s existing `isCoveredAtOrBefore` boundary filter, and document the choice explicitly in a comment.
- **Acceptance:**
  - New test verifying `session_tree` bumps `generation`, aborts in-flight workers, clears dispatch/retry state, re-evaluates `OM_ENABLED`, and prevents stale branch-A observer output from committing to branch B.

#### [ ] P0.2 Consolidator Write-Verification Gate (Pre-Tombstone Guard)
- **Files:** `src/hooks/consolidator-trigger.ts` (helper can live in `src/memory/paths.ts` or `src/hooks/consolidator-trigger.ts`)
- **Problem:** On `exit.code === 0`, `dispatchConsolidator` unconditionally promotes `staging.work` and appends `OM_OBSERVATIONS_DROPPED` for the entire `promote` batch even if the model stopped after writing zero files.
- **Implementation:**
  1. Add a pure filesystem snapshot helper `snapshotDurableTree(root: string): Map<string, string>` that walks `root` recursively (skipping dot-prefixed entries like `.runs` and skipping `INDEX.md`) and maps each relative path to a content fingerprint (e.g., SHA-256 hash via `node:crypto` `createHash("sha256")`).
  2. Capture `beforeSnapshot = snapshotDurableTree(staging.work)` immediately after `runtime.beginStaging()` and before `spawnWorker(...)`.
  3. After `exit.code === 0` (and before writing `INDEX.md` or calling `commitStaging()`), capture `afterSnapshot = snapshotDurableTree(staging.work)`.
  4. Compare `beforeSnapshot` vs `afterSnapshot` (`hasDurableChanges(before, after)`): true iff any file was added, deleted, or has a different content hash.
     - Note: comparing pre-run vs post-run snapshots of `staging.work` works identically for BOTH `staged: true` AND in-place fallback `staged: false` (`work === live`).
  5. If `!hasDurableChanges(beforeSnapshot, afterSnapshot)` while `promote.length > 0`:
     - Throw an explicit error (e.g., `"consolidator exited 0 without modifying any durable memory files; batch kept for re-fold"`), so `catch`/`finally` aborts staging, records worker failure, and leaves `promote` un-tombstoned.
- **Existing Test Impact Check:**
  - Inspect mocked consolidator `spawnWorker` implementations in `tests/barrier-e2e.test.ts`, `tests/promote-failure-e2e.test.ts`, `tests/manual-breaker-recovery.test.ts`, and `tests/session-race.test.ts`; ensure happy-path mocks actually write/update at least one durable file (e.g., `STATE.md`, `JOURNEY.md`, or a topic file) inside `opts.cwd` / `opts.env.OM_MEMORY_DIR`.
- **Acceptance:**
  - New regression tests for both `staged: true` and `staged: false`: consolidator `exit 0` with zero file changes triggers failure, aborts staging (live memory untouched), and commits `0` `OM_OBSERVATIONS_DROPPED` entries.

#### [ ] P0.3 Barrier Abort Signal, Worker Timeout, Overflow Fast-Path & `snapCutoff` Tail Cap
- **Files:** `src/config.ts`, `src/spawn/launch.ts`, `src/hooks/observer-trigger.ts`, `src/hooks/consolidator-trigger.ts`, `src/hooks/compaction-hook.ts`
- **Problem:**
  - `compaction-hook.ts` ignores `event.signal` and `event.reason`, so a hung worker freezes compaction indefinitely and `overflow` recovery runs blocking drains.
  - `spawnWorker` has no watchdog timeout.
  - `snapCutoff` has no upper bound on tail size: a single stale acked boundary in a 200k+ branch can pin a 200k tail and trigger repeated overflow loops.
  - Falling back to `proposedFirstKeptId` when pre-cutoff history is unobserved silently evicts history without an `⚠ UNOBSERVED WINDOW` warning.
- **Implementation:**
  1. **Configurable `workerTimeoutMs` (`src/config.ts`, `src/spawn/launch.ts`):**
     - Add `workerTimeoutMs: number` to `Config` (code default: `240_000` ms = 4 min; `0` allowed to disable timeout explicitly in `normalizeSettingsConfig`).
     - Pass `timeoutMs: runtime.config.workerTimeoutMs` from `observer-trigger.ts` and `consolidator-trigger.ts` into `spawnWorker`.
     - In `spawnWorker`, when `timeoutMs > 0`, arm a timer (`unref()`) that kills the child (`SIGTERM`, then `SIGKILL` after 3s) and resolves with non-zero exit code + clear stderr message (`"worker timed out after <N>ms"`). Clear timer on close/error.
  2. **Wire `event.signal` (`src/hooks/compaction-hook.ts`):**
     - Add an abort helper (`raceWithAbort(promise, signal)` / `isAborted(signal)`) so waiting on `whenWorkersIdle()`, `whenObserversIdle()`, and `whenConsolidatorIdle()` exits promptly if `event.signal` aborts.
     - Attach a listener on `event.signal` for the duration of the barrier that aborts workers spawned during the barrier (clean up listener in `finally`).
     - When `event.signal?.aborted`, return `{ cancel: true }` immediately without hanging.
  3. **Overflow fast-path (`src/hooks/compaction-hook.ts`):**
     - Detect `const isOverflow = event.reason === "overflow"`.
     - When `isOverflow` is true: skip blocking `whenWorkersIdle()` wait (aborting or letting background settle independently without blocking overflow recovery), skip the pre-tail observer drain loop, and skip barrier consolidation. Proceed straight to cutoff snap + deterministic render.
  4. **Bound `snapCutoff` tail (`src/hooks/compaction-hook.ts`):**
     - Extend `snapCutoff(branch, proposedFirstKeptId, tailTokens, maxTailTokens?)`:
       - Compute `maxTailTokens = Math.max(tailTokens * 2, Math.floor(runtime.config.compactAtContextTokens * 0.4))`.
       - During boundary scan, skip any acked boundary whose `tail > maxTailTokens`.
       - On `isOverflow`, also ensure `snapped` does not keep a larger tail than `proposedFirstKeptId` (if snapped tail exceeds `maxTailTokens` or proposed cutoff is strictly closer/smaller during overflow, fall back to `proposedFirstKeptId`).
  5. **No silent eviction on fallback (`src/hooks/compaction-hook.ts`):**
     - Determine if `snapped` fell back (or evicted entries strictly before `snapped` that are not covered by any acked boundary after `latestAckedCoverageIndex(branch)`).
     - If unobserved source entries exist strictly before `snapped`, include a synthetic `Gap` (`{ afterEntryId: latestAckedId, coversUpToId: lastUnobservedBeforeCutoffId, attempts: 2 }`) in `gaps` passed to `renderSummaryV2` (without mutating the branch if pure render, or recording clearly), ensuring `⚠ UNOBSERVED WINDOW [...]` renders whenever unobserved history is evicted.
- **Acceptance:**
  - Aborted `event.signal` exits `session_before_compact` in `<500ms` and terminates child worker.
  - `workerTimeoutMs` kills a hanging child process and reports timeout error cleanly.
  - `event.reason === "overflow"` skips blocking observer drain and barrier consolidation.
  - `snapCutoff` with a 200k+ stale boundary falls back instead of pinning a 200k tail, and emits `⚠ UNOBSERVED WINDOW` when unobserved history is evicted.

#### [ ] P0.4 Exact Barrier Drain Threshold
- **Files:** `src/hooks/compaction-hook.ts`, `src/hooks/observer-trigger.ts`
- **Problem:** `drainThreshold = Math.max(tailTokens, chunkTokens)` triggers a blocking 30k observer when `remaining` is in `[45k..60k]` (for `tailTokens=45k, chunkTokens=30k`), whose boundary `snapCutoff` then discards because `|rem - tail| <= |(rem - chunk) - tail|` (and `snapCutoff` uses strict `<`).
- **Implementation:**
  1. Compute exact midpoint stop threshold:
     `const drainStopTokens = tailTokens + Math.floor(runtime.config.chunkTokens / 2);`
  2. Change barrier drain loop condition from `remainingUnobserved() >= drainThreshold` to **strict** `remainingUnobserved() > drainStopTokens` (keep `runtime.failedSlices.length > 0` retry condition intact).
  3. Pass `stopAtTailTokens: drainStopTokens` to `evaluateObserverTriggers(..., { allowDuringBarrier: true, stopAtTailTokens: drainStopTokens })` (note: `observer-trigger.ts` already breaks when `remaining <= opts.stopAtTailTokens`, matching strict `>`).
- **Existing Test Impact Check:**
  - Verify `tests/barrier-e2e.test.ts` (for `chunkTokens: 20, tailTokens: 20`: `drainStopTokens = 30`, `e1+e2 = 36 > 30` remains valid; inspect all other barrier-drain test fixtures in `tests/barrier-e2e.test.ts`).
- **Acceptance:**
  - For `tailTokens=45000, chunkTokens=30000`: `rem=46000` and `rem=60000` trigger `0` barrier observer dispatches; `rem=65000` triggers `1` drain dispatch.

---

### Phase P1: Recall Fidelity (ID/EN), Trust Math & Consolidator Prompt Hygiene

#### [ ] P1.1 Sublinear Trust Normalization & BeliefUnit Token Denominator
- **Files:** `src/ledger/trust.ts`, `src/ledger/render.ts`
- **Problem:** Linear `/ Math.max(1, meta.tokenCount)` lets 4-10 token trivial `tool-derived` `event` lines outscore 50-80 token `user-asserted` `decision` lines by up to 3.75x. Furthermore, multi-member `BeliefUnit` scores only use `winner.tokenCount` instead of total unit tokens.
- **Implementation:**
  1. In `src/ledger/trust.ts`:
     - Export `export const TRUST_TOKEN_FLOOR = 20;`
     - Update `scoreLine(meta)`:
       ```ts
       return (kindWeight * provWeight * staleness * compounding) / Math.sqrt(Math.max(TRUST_TOKEN_FLOOR, meta.tokenCount));
       ```
  2. In `src/ledger/render.ts`:
     - When building `rankedUnits` for section `[6]`, compute `unitTokens` as the sum of member token counts, and score the unit using `{ ...winnerMeta, tokenCount: unitTokens }` so multi-member belief units are normalized against their true total token footprint.
- **Existing Test Impact Check:**
  - Update exact formula assertions in `tests/trust.test.ts` to match `/ Math.sqrt(Math.max(20, tokenCount))`, keeping all relative ordering invariants (kind weights, provenance weights, staleness decay, supersession compounding, tie-breaks) verified.
- **Acceptance:**
  - Regression test: 80-token fresh `user-asserted` `decision` outranks 5-token stale `tool-derived` `event`; under a tight budget, `packKnapsack` keeps a 45-60 token `user-asserted` `decision` over trivial 4-5 token events.

#### [ ] P1.2 Bilingual ID/EN Stop Words, Narrowed Supersession Cues & Floored `relevanceScore`
- **Files:** `src/ledger/supersede.ts`, `src/ledger/render.ts`
- **Problem:**
  - Missing Indonesian stop words cause unrelated Indonesian observations to pair as false supersessions and poison section `[5] Relevant memory`.
  - Bare `\bover\b` in `SUPERSESSION_CUE_RE` triggers false supersessions on ordinary phrases like `"requests over HTTP"`.
  - Raw shared-token count in `relevanceScore` favors verbose 360-char excerpts over concise technical topic summaries, while unfloored `1/sqrt(size)` lets 2-token fragments beat multi-match excerpts.
- **Implementation:**
  1. In `src/ledger/supersede.ts`:
     - Add Indonesian glue stop words to `STOP_WORDS`:
       `"yang", "untuk", "dengan", "dari", "tidak", "bisa", "akan", "sudah", "belum", "ini", "itu", "atau", "pada", "juga", "harus", "karena", "jadi", "ada", "tapi", "pakai", "buat", "masih", "bukan", "semua", "lagi", "baru", "saja", "kalau", "jika", "saat", "agar", "biar", "lebih", "sangat", "hanya", "dalam", "oleh", "tetap"`.
     - Remove bare `over` from `SUPERSESSION_CUE_RE` (keep specific phrases like `switching from|switched from|switched to|replacing|replaced|replaces|instead of|changed from|changed to|no longer|superseded|supersedes|reverted|corrected|rather than`).
     - Add Indonesian supersession cues to `SUPERSESSION_CUE_RE`:
       `ganti ke|diganti|ubah ke|diubah ke|bukan lagi|pindah dari|pindah ke|batal|revisi`.
  2. In `src/ledger/render.ts`:
     - Export `export const RELEVANCE_LENGTH_FLOOR = 8;`
     - Update `sharedWith` / `relevanceScore(query, text)` to return length-normalized lexical score:
       ```ts
       const textTokens = identifierTokens(text);
       if (queryTokens.size === 0 || textTokens.size === 0) return 0;
       let shared = 0;
       for (const token of textTokens) if (queryTokens.has(token)) shared++;
       return shared === 0 ? 0 : shared / Math.sqrt(Math.max(RELEVANCE_LENGTH_FLOOR, textTokens.size));
       ```
     - Confirm both `scoreTopicEntries` and `scoreTeaserEntries` use this exact normalized score.
- **Existing Test Impact Check:**
  - Update `tests/relevant.test.ts` lines expecting exact raw integer counts (e.g., `toBe(2)`) to check normalized scores (`toBeCloseTo(2 / Math.sqrt(8), 6)` and relative ordering).
  - Verify `tests/supersede.test.ts` passes with bare `\bover\b` removed (check if any test relied on `\bover\b`).
- **Acceptance:**
  - Non-contradictory Indonesian observations sharing `yang/untuk/tidak/dengan` yield `0` supersession pairs.
  - `"requests over HTTP"` vs `"HTTP keepalive timeout"` yields `0` supersession pairs.
  - Indonesian supersession phrase (`"User ganti ke React Query, bukan lagi SWR"`) produces `1` valid pair.
  - Indonesian query `"tolong cek kenapa yang untuk auth tidak bisa jalan"` ranks `Auth JWT middleware` above unrelated deploy notes containing Indonesian stop words.
  - 10-token excerpt matching 2 exact tokens outscores 2-token fragment matching 1 token.

#### [ ] P1.3 Segment-Budgeted `buildCompactionQuery` + `customInstructions`
- **Files:** `src/hooks/compaction-hook.ts`
- **Problem:** `buildCompactionQuery` concatenates `recentMessages[0]`, `## Next`, `## Open loops`, and older messages, then slices the joined string to `QUERY_MAX_CHARS` (2000). A >2000-char user prompt starves `## Next` and `## Open loops` completely. Also `event.customInstructions` (e.g., `/compact focus on auth`) is ignored.
- **Implementation:**
  1. Update signature: `buildCompactionQuery(branch: Entry[], state?: StateDoc, customInstructions?: string): string | undefined`.
  2. Budget-slice each segment before joining (total capped to `QUERY_MAX_CHARS = 2000`):
     - `customInstructions` (when present): up to 300 chars (placed first so explicit `/compact <focus>` gets highest visibility).
     - `recentMessages[0]`: up to 800 chars (or 900 when no `customInstructions`).
     - `STATE.md ## Next`: up to 450 chars.
     - `STATE.md ## Open loops`: up to 350 chars.
     - Older user messages (`recentMessages.slice(1)`): fill remaining budget up to `QUERY_MAX_CHARS`.
  3. Pass `event.customInstructions` from `session_before_compact` into `buildCompactionQuery(branch, state, event.customInstructions)`.
- **Acceptance:**
  - New test: a 2500-char user prompt still retains `## Next`, `## Open loops`, and `customInstructions` inside the returned query (`<= 2000` chars).

#### [ ] P1.4 Inline `STATE.md` and `DEATHS.md` in `buildConsolidatorPrompt`
- **Files:** `src/hooks/consolidator-trigger.ts`
- **Problem:** `buildConsolidatorPrompt` injects `INDEX.md`, `strats`, and `JOURNEY.md`, but omits `STATE.md` and `DEATHS.md`, risking blind overwrites of `STATE.md` and wasting 1-2 tool turns per consolidation.
- **Implementation:**
  1. Import `readState` and `readDeaths` from `../memory/paths.js` in `src/hooks/consolidator-trigger.ts`.
  2. Include fenced blocks in `buildConsolidatorPrompt`:
     - `===== CURRENT STATE (.memory/STATE.md: live task state) =====` (`state?.body ?? "(empty: no state yet; create one with all 7 required headings)"`)
     - `===== CURRENT DEATHS (.memory/DEATHS.md: rejected approaches; append only) =====` (included when present, or short empty placeholder).
- **Acceptance:**
  - New test in `tests/consolidator.test.ts`: `buildConsolidatorPrompt` includes existing `STATE.md` and `DEATHS.md` contents verbatim when present, and explicit empty placeholders when absent.

---

## 4. Optional Config Hygiene (Outside Repo, Only If User Confirms)

File: `~/.pi/agent/settings.json` (do NOT modify automatically unless Yusuf explicitly approves):
- Remove misleading `"serialWorkers": false` (always normalized to `true` in `src/config.ts`).
- Optionally set `"workerTimeoutMs": 240000` once P0.3 lands.
- Optionally tune `models.observer.thinking` to `"medium"` or `"low"` while keeping `consolidator` at `"high"` to cut barrier wait latency.

---

## 5. Final Verification & Kill-Criteria Gate

Before considering execution complete, run and verify all of the following:

1. **Typecheck:** `npm run typecheck` exits `0`.
2. **Full test suite:** `npm test` exits `0` (all 448+ existing tests passing + all new P0/P1 regression tests passing).
3. **Determinism gate:** `renderSummaryV2` produces byte-identical output on repeated runs with identical durable inputs.
4. **No invariant regression:** Zero `pi` imports added under `src/ledger/` or `src/memory/`; zero per-turn prompt injections added; `serialWorkers` remains strictly `true`.
5. **Kill criterion:** Revert any individual sub-change that breaks deterministic rendering or introduces flakiness/regressions in existing barrier/staging E2E tests.
