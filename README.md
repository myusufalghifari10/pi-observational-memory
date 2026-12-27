# pi-observational-memory

Tiered, subprocess-backed observational memory for [pi](https://pi.dev): a strictly sequential worker pipeline distills conversation chunks into observations, files them into durable `.memory/` markdown files, and deterministically rehydrates context on compaction (zero LLM calls on the render path).

> Built on [amosblomqvist/pi-observational-memory](https://github.com/amosblomqvist/pi-observational-memory) (MIT, © 2026 Amos Blomqvist), inspired by [Mastra](https://mastra.ai) and [elpapi42/pi-observational-memory](https://github.com/elpapi42/pi-observational-memory), with a v4 rebuild for trust-weighted lossless rehydration.

## How it works

```
conversation ledger (branch-local, chunks cut at safe boundaries)
  └─ observer (headless pi subprocess, ONE at a time)
       fenced chunk + PREVIOUS CONTEXT (last 8 obs + STATE Goal/Constraints)
       → record_observations (om.observations.recorded)
         └─ pool ≥ consolidateAtPoolTokens → consolidator (from settled state)
              hardlink work generation → atomic writes → single-rename promote
              .memory/<session>/{*.md, INDEX.md, JOURNEY.md, STATE.md, DEATHS.md, strats/*.md}
                └─ context ≥ compactAtContextTokens → MEMORY BARRIER:
                     wait in-flight observers → drain unobserved pre-tail chunks
                     → run due consolidation (retry once on failure) → flush-ack gate
                     → model-free render → keep verbatim tail
```

**Three tiers:**
1. **Raw**: branch-local session ledger (`/tree` rolls back memory; spend sums monotonically across all branches).
2. **Observations**: `{timestamp, content, tokenCount, kind?, sourceEntryId?}` records in a bounded buffer (`kind`: `assertion`, `decision`, `completion`, `preference`, `event`, `question`, `rejected`, `strat`).
3. **Durable**: `.memory/<sessionId>/` markdown files (promoted atomically via `<sessionId>` symlink to `<sessionId>.g<N>`, with copy/in-place fallback), grep-able and fork-seeded into child sessions.

**Render order** (zero LLM calls, byte-identical for identical durable state):
1. Instructions & context policy (includes standing reflex to grep `DEATHS.md` before new approaches)
2. `## State (as of …)` (`STATE.md` verbatim: Goal, Constraints, Plan, Done, Blocked, Next, Open loops)
3. `## Journey` (descriptive project history)
4. `## Memory map` (anergy flags + death stubs)
5. `## Relevant memory` (top-`relevantTopK`, default 5, length-normalized lexical match `shared / sqrt(max(8, candidateTokens))` against a segment-budgeted query combining `customInstructions`, up to 3 recent non-`om.*` user/custom messages, and `STATE.md` `## Next`/`## Open loops`, capped at 2,000 chars; candidates are topic summaries + non-anergic body excerpts, falling back to `STATE.md` lines if no topics exist; omitted if empty)
6. `## Observations` (trust-packed within `renderBudgetTokens`, default 18k, then re-sorted chronologically; corrections stay adjacent as `believed:` → `now:` with chains capped at `MAX_BELIEF_CHAIN = 4`)
7. `## Strats` (one-line procedural cues from `strats/*.md`)
8. `## Open loops` (repeated recency anchor from `STATE.md`)
9. Gap markers

| `om.observations.gap` | Meaning | Rendered |
|---|---|---|
| `attempts: 0` | Clean run with nothing worth recording (silent ack) | nothing |
| `attempts: 2` | Retry cap hit; chunk skipped (still counts as acked coverage) | `⚠ UNOBSERVED WINDOW [after..covers]` |

Old v1 ledgers (without `kind`/`sourceEntryId`) automatically fall back to chronological order, keeping output compatible.

## Key features

- **Strictly sequential pipeline:** exactly one worker subprocess (observer or consolidator) runs at a time; consolidator gets priority when due.
- **Pre-compaction memory barrier:** waits for in-flight observers, drains unobserved chunks past the exact snap midpoint `tailTokens + floor(chunkTokens / 2)` (`allowDuringBarrier`, `stopAtTailTokens`), runs a due consolidation (retried once if it fails while compaction waits; background failures do not retry), honors `event.signal` cancellation, and fast-paths `event.reason === "overflow"` by skipping blocking waits, drains, and consolidation.
- **Flush-ack gate & bounded tail:** compaction snaps to `om.observations.recorded` or `om.observations.gap` boundaries within `max(tailTokens * 2, floor(compactAtContextTokens * 0.4))` (never expanding the tail during overflow); any fallback/overflow eviction of unobserved history emits a synthetic `⚠ UNOBSERVED WINDOW` marker.
- **Trust-weighted packing:** `KIND_W × PROV_W × staleness × 0.85^supersessions ÷ sqrt(max(20, tokens))` (`src/ledger/trust.ts`), with multi-member belief units scored against total unit tokens so detailed user decisions outrank short low-trust noise.
- **Corrections, never deletions:** deterministic bilingual EN/ID lexical detector gated by supersession cues and identifier overlap ratio (`src/ledger/supersede.ts`); losing facts remain in the ledger.
- **Negative & procedural memory:** `DEATHS.md` tracks `rejected: <approach> because <reason> (verify: …)` (vanished verify targets downgrade to `possibly-revived`, marked `re-verify before retrying`); consolidator files `strat`/`strat:` observations into `strats/<slug>.md`.
- **Context bridging & noise control:** observers receive the 8 latest observations plus `STATE.md` `## Goal`/`## Constraints`, accept optional `sourceEntryId`, and skip trivial acknowledgements and routine `TaskUpdate`/`TaskList` bookkeeping.
- **Anergy (stale-memory detection):** checks topic `asserts:` paths against the live repo (with a cached depth-1/depth-2 sub-repo scan, max 500 dirs, when `projectCwd` is a parent directory); stale unmentioned topics demote to one-line stubs.
- **Crash-isolated staged consolidation:** inlines `STATE.md` and `DEATHS.md` (alongside `INDEX.md`, `strats/`, and `JOURNEY.md`), writes into a hardlink generation copy, verifies at least one durable file changed via pre/post SHA-256 snapshot before promoting via a single atomic `rename()` and tombstoning (safe for both staged and in-place fallback); crashes or zero-write exits leave live memory untouched and the batch un-tombstoned.
- **Circuit breaker:** 3 consecutive worker failures pause the pipeline (shown in footer & `/om:status`); any success or manual `/om:consolidate`, `/om:observer`, or `/om off` → `/om on` resets it.
- **Transport, timeout & `/tree` hardening:** NUL-stripped argv; `-p` kickoff prompts piped via `stdin` to avoid Linux's 128 KiB `MAX_ARG_STRLEN` `E2BIG` on 30k+ token chunks; `workerTimeoutMs` watchdog (default 240s, `0` disables) with `SIGTERM` -> `SIGKILL` escalation; `resolveProviderExtensionPaths()` auto-discovers extension-registered providers from `settings.json` and `~/.pi/agent/extensions/` and passes them via `-e` (with `--no-extensions`); fork-seeding passes `dereference: true` so child sessions copy a real directory instead of a parent `.g<N>` symlink; consolidator tools are sandboxed to `.memory/`; `session_tree` and generation-gated commits isolate branch switches and reloads.
- **Secret redaction & accounting:** `src/redact.ts` redacts known key/token/password patterns on observation content and outgoing worker prompts; worker spend is summed monotonically across branches.
- **Off by default:** nothing runs until `/om on`; `passive: true` disables all triggering.

## Commands

| Command | Action |
|---|---|
| `/om on` / `/om off` | Enable or disable the pipeline for this session (persisted; default **OFF**) |
| `/om:status` | Clocks, pools, in-flight workers, cost, last error, ASCII timeline |
| `/om:compact` | Force compaction now (runs memory barrier first) |
| `/om:consolidate` | Force pool consolidation now; clears a paused circuit breaker |
| `/om:observer` | Force an observer run (or retry queued failed chunk); clears a paused circuit breaker |
| `/om-sequential` | Informational no-op (pipeline is always sequential) |
| `/om-change-model` | Live picker: role → provider → model → thinking level (saves to global settings) |
| `/strat` | List procedural strats; `/strat <cue>` shows one in full |

## Install

Requirements: **Node.js ≥ 20**, **git**, and [pi](https://pi.dev) run at least once.

**Linux / macOS (or Git Bash on Windows):**
```bash
git clone https://github.com/myusufalghifari10/pi-observational-memory.git
cd pi-observational-memory
sh scripts/install.sh
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/myusufalghifari10/pi-observational-memory.git
cd pi-observational-memory
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

Flags: `--test` (run full test suite before registering), `--no-register` (skip editing settings).
`scripts/install-core.cjs` installs dependencies, runs `tsc --noEmit`, registers the repo in `~/.pi/agent/settings.json` `packages` (with `.bak` backup), and seeds `observational-memory` only if absent. Restart pi and run `/om on`.

## Configuration

Configured under `observational-memory` in `~/.pi/agent/settings.json`, optionally overridden per project in `<project>/.pi/settings.json` (field-by-field merge: project → global → defaults). Seeded block from `scripts/install-core.cjs`:

```json
"observational-memory": {
  "chunkTokens": 15000,
  "chunkOverlapTokens": 0,
  "poolTargetTokens": 12000,
  "consolidateAtPoolTokens": 20000,
  "compactAtContextTokens": 264000,
  "tailTokens": 30000,
  "journeyTargetTokens": 1000,
  "renderBudgetTokens": 18000,
  "relevantTopK": 5,
  "observerConcurrency": 4,
  "serialWorkers": true,
  "resumeAfterMidRunCompaction": true,
  "workerTimeoutMs": 240000,
  "passive": false,
  "debugLog": false
}
```

Optional worker model override (otherwise unset `models.*` falls back to built-in defaults; partial project overrides merge field-by-field with global):

```json
"models": {
  "observer":     { "provider": "<provider>", "id": "<model>", "thinking": "low" },
  "consolidator": { "provider": "<provider>", "id": "<model>", "thinking": "medium" }
}
```

- **Code defaults (`src/config.ts`):** differ from the seeded block only in `chunkTokens` `10_000`, `poolTargetTokens` `10_000`, `consolidateAtPoolTokens` `15_000`, `compactAtContextTokens` `64_000`, `tailTokens` `20_000`.
- `serialWorkers` is forced to `true` in `normalizeSettingsConfig`; `observerConcurrency` is retained only for compatibility.
- Memory barrier, staged consolidation, write-verified tombstoning, retry-once-on-barrier-failure, and circuit-breaker recovery are fixed pipeline behavior. `workerTimeoutMs` defaults to `240_000` ms (4 min; set `0` to disable), sending `SIGTERM` followed by `SIGKILL` escalation.
- `passive: true` (or `PI_OM_PASSIVE=true`) suppresses all triggering.

### Recommended Profiles (1M-Context Models)

Pick a profile based on your main model family. Both profiles keep `renderBudgetTokens == consolidateAtPoolTokens` (zero eviction dead zone before consolidation) and scale `tailTokens` / pool thresholds proportionally to the compaction cycle.

| Parameter | Profile 1: All-Rounder *(Opus 5.6, Fable 5.2, GPT-6.3 Astra, mixed)* | Profile 2: Gemini 4 Neon / Carbon *(high-retention 1M)* |
|---|---:|---:|
| `chunkTokens` | `25000` | `25000` |
| `poolTargetTokens` | `15000` | `18000` |
| `consolidateAtPoolTokens` | `30000` | `35000` |
| `compactAtContextTokens` | `380000` | `480000` |
| `tailTokens` | `50000` | `60000` |
| `journeyTargetTokens` | `2000` | `2000` |
| `renderBudgetTokens` | `30000` | `35000` |
| `relevantTopK` | `8` | `8` |
| `workerTimeoutMs` | `240000` | `240000` |

- **Profile 1 (All-Rounder):** Use when switching across Claude (Opus 5.6, Fable 5.2, Sonnet 5.6), OpenAI (GPT-6.3 Astra), and Gemini under one config. Stays close to Claude Code's ~367k auto-compact window while keeping `tailTokens = 2 x chunkTokens` (`±12.5k` max snap delta). *(If calling GPT-6.3 Astra directly on tiered API billing with the >272k 2x pricing cliff, lower `compactAtContextTokens` to `260000`, `tailTokens` to `40000`, `chunkTokens` to `20000`, `poolTargetTokens` to `12000`, and `consolidateAtPoolTokens` / `renderBudgetTokens` to `24000`.)*
- **Profile 2 (Gemini 4 Neon / Carbon):** Use when running primarily on Gemini 4 Neon or Carbon. Exploits their stronger 256k-1M retention (aligned with `agy`'s 512k default) to extend prompt-cache lifetime and compact less often.

**Profile 1 (`~/.pi/agent/settings.json`):**
```json
"observational-memory": {
  "chunkTokens": 25000,
  "poolTargetTokens": 15000,
  "consolidateAtPoolTokens": 30000,
  "compactAtContextTokens": 380000,
  "tailTokens": 50000,
  "journeyTargetTokens": 2000,
  "renderBudgetTokens": 30000,
  "relevantTopK": 8,
  "workerTimeoutMs": 240000
}
```

**Profile 2 (`~/.pi/agent/settings.json`):**
```json
"observational-memory": {
  "chunkTokens": 25000,
  "poolTargetTokens": 18000,
  "consolidateAtPoolTokens": 35000,
  "compactAtContextTokens": 480000,
  "tailTokens": 60000,
  "journeyTargetTokens": 2000,
  "renderBudgetTokens": 35000,
  "relevantTopK": 8,
  "workerTimeoutMs": 240000
}
```

## Development

```bash
npm install
npm test              # vitest: 44 test files, 479 tests
npm run typecheck     # tsc --noEmit
sh scripts/install.sh --test --no-register
```

`src/ledger/*` and `src/memory/*` are pure TypeScript (zero pi imports); hooks, commands, and spawn live in the shell layer; headless workers live in `agent/`.

## Limitations

- No built-in vector search or recall-by-id tool (retrieval is filesystem grep over `.memory/`).
- No attachment/image size or type gates (observations are secret-redacted, not attachment-filtered).
- Memory is per-session (fork-seeded, not project-shared).
- `.runs/` IPC files are garbage-collected only at session start, after 7 days.
- Worker watchdog defaults to `240_000` ms (`workerTimeoutMs: 0` restores unbounded waits unless cancelled via `event.signal`).
- Staging uses one hardlink copy per consolidation (falls back to byte copy, then in-place if `link()` is unsupported).

## License

MIT, see [LICENSE](./LICENSE) (© 2026 Amos Blomqvist). Lineage: [Mastra](https://mastra.ai), [elpapi42/pi-observational-memory](https://github.com/elpapi42/pi-observational-memory), [amosblomqvist/pi-observational-memory](https://github.com/amosblomqvist/pi-observational-memory). Not wired to `pi-second-brain`.
