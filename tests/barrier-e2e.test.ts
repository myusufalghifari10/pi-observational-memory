/**
 * S2/S3 end-to-end: the compaction barrier owns the ordering rule (observers settle → a due
 * consolidation runs STAGED → the render happens), and a failed consolidation leaves the live
 * memory untouched, the batch re-foldable, and no work generation behind.
 *
 * `spawnWorker` is mocked (no real `pi` subprocess is ever spawned), but the mock honours the
 * real contract it is handed: it writes into the worker's cwd (`staging.work`), which is exactly
 * what a consolidator does. That is what makes these assertions meaningful — the point is where
 * those writes become visible, and when.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { evaluateConsolidatorTrigger } from "../src/hooks/consolidator-trigger.js";
import { OM_OBSERVATIONS_DROPPED, OM_OBSERVATIONS_RECORDED } from "../src/ledger/index.js";
import { Runtime } from "../src/runtime.js";
import { observation, observationsRecordedEntry, rawMessage, type TestEntry } from "./fixtures/session.js";

const h = vi.hoisted(() => ({ spawnWorker: vi.fn(), order: [] as string[] }));

vi.mock("../src/spawn/launch.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, spawnWorker: h.spawnWorker };
});

type HookHandler = (event: unknown, ctx: unknown) => Promise<any>;
type SpawnOpts = { cwd: string; env: NodeJS.ProcessEnv };

/**
 * The hook's pi stub must behave like pi: `appendEntry` records the ledger entry AND makes it part
 * of the branch `getBranch()` returns. A stub that only records (without mutating the branch) can
 * never drain the pool, because the fold would keep seeing the pre-tombstone observations — which
 * makes the queue re-dispatch forever. That trap is pinned here so a regression cannot hide.
 */
function makeHandler(
	runtime: Runtime,
	branch: TestEntry[],
): { handler: HookHandler; appended: Array<{ type: string; data: any }> } {
	const handlers: Record<string, HookHandler> = {};
	const appended: Array<{ type: string; data: any }> = [];
	let seq = 0;
	const pi = {
		on: (name: string, fn: HookHandler) => (handlers[name] = fn),
		appendEntry: (type: string, data: unknown) => {
			appended.push({ type, data });
			seq += 1;
			branch.push({
				type: "custom",
				id: `appended-${seq}`,
				parentId: null,
				timestamp: "2026-05-02T10:05:00.000Z",
				customType: type,
				data,
			} as TestEntry);
		},
	};
	registerCompactionHook(pi as never, runtime);
	const handler = handlers["session_before_compact"];
	if (!handler) throw new Error("session_before_compact handler not registered");
	return { handler, appended };
}

/** Seed a project: `.pi/settings.json` (threshold) + a live memory root + a branch with a pool. */
function seed(cwd: string, consolidateAtPoolTokens: number): { memoryRoot: string; branch: TestEntry[] } {
	const memoryRoot = join(cwd, ".memory", "sess-1");
	mkdirSync(memoryRoot, { recursive: true });
	writeFileSync(join(memoryRoot, "STATE.md"), "## Goal\nKeep memory executable\n## Open loops\n- finish S2\n");
	writeFileSync(join(memoryRoot, "JOURNEY.md"), "## 2026-05-02\nBarrier landed.\n");
	writeFileSync(
		join(memoryRoot, "topic.md"),
		"---\nid: topic\ntitle: Topic\nsummary: a topic\nupdated: 2026-05-02 10:00\n---\nBody.\n",
	);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "settings.json"),
		JSON.stringify({ "observational-memory": { consolidateAtPoolTokens, poolTargetTokens: 10 } }),
	);
	const branch: TestEntry[] = [
		rawMessage("e1", "hello"),
		observationsRecordedEntry("e2", {
			observations: [
				observation("2026-05-02T10:00:01", {
					content: "fact one",
					tokenCount: 20,
					kind: "assertion",
					sourceEntryId: "e1",
				}),
				observation("2026-05-02T10:00:02", { content: "fact two", tokenCount: 20, kind: "event", sourceEntryId: "e1" }),
			],
			coversUpToId: "e1",
		}),
		rawMessage("e3", "tail one"),
		rawMessage("e4", "tail two"),
	];
	return { memoryRoot, branch };
}

/** Recursive content snapshot read THROUGH the live path (follows the generation symlink). */
function snapshot(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(root)) return out;
	const walk = (dir: string, rel: string): void => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			const next = rel ? `${rel}/${name}` : name;
			// statSync (not lstatSync): the point is what a reader of the LIVE path sees.
			if (statSync(full).isDirectory()) walk(full, next);
			else out[next] = readFileSync(full, "utf-8");
		}
	};
	walk(root, "");
	return out;
}

function generationDirs(memoryRoot: string): string[] {
	return readdirSync(dirname(memoryRoot)).filter((name) => name.startsWith("sess-1.g"));
}

function makeRuntime(cwd: string, memoryRoot: string): Runtime {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.memoryRoot = memoryRoot;
	runtime.ensureConfig(cwd);
	return runtime;
}

function makeCtx(cwd: string, branch: TestEntry[]) {
	return {
		hasUI: false,
		cwd,
		sessionManager: { getBranch: () => branch, getEntries: () => branch },
		getContextUsage: () => ({ tokens: null }),
	};
}

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "om-barrier-e2e-"));
	h.order.length = 0;
	h.spawnWorker.mockReset();
});
afterEach(() => {
	rmSync(cwd, { recursive: true, force: true });
});

describe("S2 barrier ordering (observer → consolidation → render)", () => {
	it("waits for in-flight observers, consolidates, promotes the staged writes, then renders", async () => {
		const { memoryRoot, branch } = seed(cwd, 30);
		const runtime = makeRuntime(cwd, memoryRoot);
		expect(runtime.config.consolidateAtPoolTokens).toBe(30); // project layer honoured

		const { handler, appended } = makeHandler(runtime, branch);

		let releaseObserver!: () => void;
		const observerTask = new Promise<void>((resolve) => {
			releaseObserver = () => {
				h.order.push("observer-settled");
				runtime.observersInFlight.delete("obs-1"); // production: dispatchObserver's finally
				resolve();
			};
		});
		runtime.trackObserverTask(observerTask);
		runtime.observersInFlight.set("obs-1", { controller: new AbortController(), coversUpToId: "e1" });

		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			if (h.spawnWorker.mock.calls.length > 5) {
				throw new Error("consolidation loop: spawnWorker re-dispatched more than 5 times");
			}
			h.order.push("consolidator-spawned");
			// A real consolidator writes into its sandbox root — pinned here so the promote assertions
			// below prove those writes only become live through the swap.
			writeFileSync(join(opts.cwd, "consolidated.md"), "staged write\n");
			expect(dirname(opts.cwd)).toBe(dirname(memoryRoot)); // ...in a generation, not in place
			return { code: 0, signal: null, stderr: "" };
		});

		const pending = handler({ preparation: { firstKeptEntryId: "e3", tokensBefore: 1234 } }, makeCtx(cwd, branch));
		await Promise.resolve();
		expect(h.order).toEqual([]); // nothing may run while an observer is in flight

		releaseObserver();
		const result = (await pending) as { compaction?: { summary?: string } };

		expect(h.order).toEqual(["observer-settled", "consolidator-spawned"]);
		expect(h.spawnWorker).toHaveBeenCalledTimes(1); // pool drained below the threshold → no re-dispatch
		expect(appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED)).toHaveLength(1);
		expect((result.compaction?.summary ?? "").length).toBeGreaterThan(0);

		// the staged write is live only after the promote
		expect(readFileSync(join(memoryRoot, "consolidated.md"), "utf-8")).toBe("staged write\n");
		expect(lstatSync(memoryRoot).isSymbolicLink()).toBe(true);
		expect(generationDirs(memoryRoot)).toHaveLength(1); // previous generation GC'd

		expect(runtime.lastPromote).toBe("promoted");
		expect(runtime.lastBarrier?.consolidationMs).toBeGreaterThanOrEqual(0);
		expect(runtime.compactionBarrier).toBe(false); // cleared by the hook's finally
	});

	it("does NOT force a consolidation when the pool is below the threshold", async () => {
		const { memoryRoot, branch } = seed(cwd, 10_000);
		const runtime = makeRuntime(cwd, memoryRoot);
		runtime.lastPromote = "promoted"; // an EARLIER run's outcome (audit N2: must not be reported here)
		h.spawnWorker.mockImplementation(async () => {
			h.order.push("consolidator-spawned");
			return { code: 0, signal: null, stderr: "" };
		});

		const { handler } = makeHandler(runtime, branch);
		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e3", tokensBefore: 1234 } },
			makeCtx(cwd, branch),
		)) as { compaction?: { summary?: string } };

		expect(h.spawnWorker).not.toHaveBeenCalled();
		expect(h.order).toEqual([]);
		expect((result.compaction?.summary ?? "").length).toBeGreaterThan(0);
		expect(runtime.lastBarrier?.consolidationMs).toBeUndefined();
		// The stale field is untouched, but THIS barrier reports no promote outcome of its own.
		expect(runtime.lastPromote).toBe("promoted");
		expect(runtime.lastBarrier?.promote).toBeUndefined();
	});

	/**
	 * Requirement 4 of #10: a FAILED consolidation must never cost the user the compaction. The
	 * task settles even on failure, so the barrier stops waiting, re-snaps and renders — the hook
	 * must NOT return `cancel` (that would leave the context unsummarized for no reason) and the
	 * un-promoted batch must stay re-foldable.
	 */
	it("a FAILED consolidation inside the barrier still renders (no cancel) and keeps the batch", async () => {
		const { memoryRoot, branch } = seed(cwd, 30);
		const runtime = makeRuntime(cwd, memoryRoot);
		const before = snapshot(memoryRoot);
		const { handler, appended } = makeHandler(runtime, branch);

		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			writeFileSync(join(opts.cwd, "partial.md"), "half-written\n"); // the doomed run's writes
			return { code: 1, signal: null, stderr: "boom" };
		});

		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e3", tokensBefore: 1234 } },
			makeCtx(cwd, branch),
		)) as { cancel?: boolean; compaction?: { summary?: string } };

		expect(result.cancel).toBeUndefined(); // the compaction is never cancelled by a worker failure
		expect((result.compaction?.summary ?? "").length).toBeGreaterThan(0);
		expect(appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED)).toHaveLength(0); // batch kept
		expect(snapshot(memoryRoot)).toEqual(before); // live memory byte-identical
		expect(existsSync(join(memoryRoot, "partial.md"))).toBe(false);
		expect(runtime.lastPromote).not.toBe("promoted");
		expect(runtime.compactionBarrier).toBe(false); // cleared by the hook's finally
	});

	it("drains full pre-tail observer chunks inside the barrier before consolidating/snapping", async () => {
		const memoryRoot = join(cwd, ".memory", "sess-drain");
		mkdirSync(memoryRoot, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"observational-memory": {
					chunkTokens: 20,
					tailTokens: 20,
					consolidateAtPoolTokens: 10_000,
				},
			}),
		);
		// e1 (20 tok), e2 (20 tok), e3 (16 tok) => 56 raw tokens > max(tailTokens=20, chunkTokens=20)
		const branch: TestEntry[] = [
			rawMessage("e1", "a".repeat(80), { timestamp: "2026-05-02T10:00:00.000Z" }),
			rawMessage("e2", "b".repeat(80), { timestamp: "2026-05-02T10:01:00.000Z" }),
			rawMessage("e3", "c".repeat(64), { timestamp: "2026-05-02T10:02:00.000Z" }),
		];
		const runtime = makeRuntime(cwd, memoryRoot);
		const { handler, appended } = makeHandler(runtime, branch);

		let barrierSpawns = 0;
		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			if (runtime.compactionBarrier) barrierSpawns += 1;
			const resultPath = opts.env.OM_RESULT_PATH!;
			mkdirSync(dirname(resultPath), { recursive: true });
			const idx = h.spawnWorker.mock.calls.length;
			writeFileSync(
				resultPath,
				JSON.stringify({
					observations: [
						{ timestamp: `2026-05-02 10:0${idx - 1}`, content: `drained fact ${idx}`, kind: "assertion" },
					],
				}),
			);
			return { code: 0, signal: null, stderr: "" };
		});

		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e3", tokensBefore: 56 } },
			makeCtx(cwd, branch),
		)) as { compaction?: { summary?: string; firstKeptEntryId?: string } };

		// 2 pre-tail chunks (e1, e2) drained inside the barrier, leaving e3 (16 tok < 20) in the tail.
		expect(barrierSpawns).toBe(2);
		expect(h.spawnWorker).toHaveBeenCalledTimes(2);
		expect(appended.filter((e) => e.type === OM_OBSERVATIONS_RECORDED)).toHaveLength(2);
		expect(result.compaction?.firstKeptEntryId).toBe("e3");
		expect(result.compaction?.summary).toContain("drained fact 1");
		expect(result.compaction?.summary).toContain("drained fact 2");
	});

	it("retries a failed pre-tail observer inside the barrier even when remaining tokens are below drainThreshold", async () => {
		const memoryRoot = join(cwd, ".memory", "sess-drain-retry");
		mkdirSync(memoryRoot, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"observational-memory": {
					chunkTokens: 20,
					tailTokens: 20,
					consolidateAtPoolTokens: 10_000,
				},
			}),
		);
		// e1 (20 tok) + e2 (16 tok) => 36 tok > drainThreshold (20).
		// After e1 is dispatched (dispatchedCoversUpToId = e1), remainingUnobserved() is 16 < 20.
		const branch: TestEntry[] = [
			rawMessage("e1", "a".repeat(80), { timestamp: "2026-05-02T10:00:00.000Z" }),
			rawMessage("e2", "b".repeat(64), { timestamp: "2026-05-02T10:01:00.000Z" }),
		];
		const runtime = makeRuntime(cwd, memoryRoot);
		const { handler, appended } = makeHandler(runtime, branch);

		let barrierSpawns = 0;
		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			if (runtime.compactionBarrier) barrierSpawns += 1;
			if (h.spawnWorker.mock.calls.length === 1) {
				return { code: 1, signal: null, stderr: "transient observer failure" };
			}
			const resultPath = opts.env.OM_RESULT_PATH!;
			mkdirSync(dirname(resultPath), { recursive: true });
			writeFileSync(
				resultPath,
				JSON.stringify({
					observations: [
						{ timestamp: "2026-05-02 10:00", content: "retried pre-tail fact", kind: "assertion" },
					],
				}),
			);
			return { code: 0, signal: null, stderr: "" };
		});

		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e2", tokensBefore: 36 } },
			makeCtx(cwd, branch),
		)) as { compaction?: { summary?: string; firstKeptEntryId?: string } };

		expect(barrierSpawns).toBe(2);
		expect(h.spawnWorker).toHaveBeenCalledTimes(2);
		expect(runtime.failedSlices).toHaveLength(0);
		expect(appended.filter((e) => e.type === OM_OBSERVATIONS_RECORDED)).toHaveLength(1);
		expect(result.compaction?.firstKeptEntryId).toBe("e2");
		expect(result.compaction?.summary).toContain("retried pre-tail fact");
	});
});

/**
 * #11 (owner decision): a consolidation that FAILED while a compaction was waiting earns exactly
 * ONE retry, and the render happens whatever the outcome — a worker failure must never cost the
 * user the compaction. The retry lives in the BARRIER only: a background failure neither retries
 * on this path nor triggers a compaction (its batch just stays re-foldable).
 */
describe("#11 a barrier-pending failure retries once, then folds anyway", () => {
	it("retry succeeds: two runs, one tombstone, and the staged writes go live", async () => {
		const { memoryRoot, branch } = seed(cwd, 30);
		const runtime = makeRuntime(cwd, memoryRoot);
		const { handler, appended } = makeHandler(runtime, branch);

		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			if (h.spawnWorker.mock.calls.length === 1) {
				writeFileSync(join(opts.cwd, "partial.md"), "half-written\n"); // the doomed first attempt
				return { code: 1, signal: null, stderr: "boom" };
			}
			writeFileSync(join(opts.cwd, "consolidated.md"), "staged write\n");
			return { code: 0, signal: null, stderr: "" };
		});

		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e3", tokensBefore: 1234 } },
			makeCtx(cwd, branch),
		)) as { cancel?: boolean; compaction?: { summary?: string } };

		expect(h.spawnWorker).toHaveBeenCalledTimes(2); // the attempt + exactly ONE retry
		expect(result.cancel).toBeUndefined();
		expect((result.compaction?.summary ?? "").length).toBeGreaterThan(0);
		// The retry is what drained the pool, so the batch is tombstoned exactly once.
		expect(appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED)).toHaveLength(1);
		expect(readFileSync(join(memoryRoot, "consolidated.md"), "utf-8")).toBe("staged write\n");
		expect(existsSync(join(memoryRoot, "partial.md"))).toBe(false); // the failed attempt died with its generation
		expect(generationDirs(memoryRoot)).toHaveLength(1);
		expect(runtime.lastConsolidation?.ok).toBe(true);
		expect(runtime.lastBarrier?.promote).toBe("promoted"); // telemetry reports THIS barrier's outcome
		expect(runtime.compactionBarrier).toBe(false);
	});

	it("both attempts fail: two runs inside the barrier (never a loop), render still happens, batch kept", async () => {
		const { memoryRoot, branch } = seed(cwd, 30);
		const runtime = makeRuntime(cwd, memoryRoot);
		const before = snapshot(memoryRoot);
		const { handler, appended } = makeHandler(runtime, branch);

		// Only runs that happen WHILE the barrier is open count as the attempt + its retry: the
		// post-barrier re-dispatch (the N5 pump) is a different mechanism and must not be miscounted.
		let barrierSpawns = 0;
		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			if (runtime.compactionBarrier) barrierSpawns += 1;
			writeFileSync(join(opts.cwd, "partial.md"), "half-written\n");
			return { code: 1, signal: null, stderr: "boom" };
		});

		// A UI ctx, so the retry's own notice is observable: that notice is the user-visible proof the
		// hook took the retry branch (the outcome field itself is cleared by the retry's own dispatch).
		const notices: string[] = [];
		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e3", tokensBefore: 1234 } },
			{ ...makeCtx(cwd, branch), hasUI: true, ui: { notify: (m: string) => notices.push(m) } },
		)) as { cancel?: boolean; compaction?: { summary?: string } };

		expect(barrierSpawns).toBe(2); // ONE retry — never a third attempt inside the barrier
		expect(notices.some((m) => m.includes("retrying once"))).toBe(true); // the retry branch was taken
		expect(result.cancel).toBeUndefined();
		expect((result.compaction?.summary ?? "").length).toBeGreaterThan(0);
		expect(appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED)).toHaveLength(0); // batch kept
		expect(snapshot(memoryRoot)).toEqual(before); // live memory byte-identical
		expect(existsSync(join(memoryRoot, "partial.md"))).toBe(false); // no failed write leaked into live
		expect(typeof runtime.lastBarrier?.consolidationMs).toBe("number"); // the barrier did consolidate
		expect(runtime.lastBarrier?.promote).not.toBe("promoted"); // telemetry tells the truth
		expect(runtime.compactionBarrier).toBe(false);
	});

	it("a BACKGROUND failure neither retries nor compacts (only the pre-existing pump loop runs)", async () => {
		const { memoryRoot, branch } = seed(cwd, 30);
		const runtime = makeRuntime(cwd, memoryRoot);
		const before = snapshot(memoryRoot);

		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			writeFileSync(join(opts.cwd, "partial.md"), "half-written\n");
			return { code: 1, signal: null, stderr: "boom" };
		});

		evaluateConsolidatorTrigger({ appendEntry: () => {}, on: () => {} } as never, runtime, makeCtx(cwd, branch));
		await runtime.whenConsolidatorIdle();

		// The #11 retry lives in the hook, so nothing here retries it: what remains is the pre-existing
		// pump re-dispatch, bounded by the circuit breaker — and no compaction is ever triggered.
		expect(runtime.lastBarrier).toBeUndefined();
		expect(runtime.lastConsolidation?.ok).toBe(false);
		expect(runtime.pipelinePaused).toBe(true);
		expect(h.spawnWorker.mock.calls.length).toBeLessThanOrEqual(3); // CIRCUIT_BREAKER_THRESHOLD
		expect(snapshot(memoryRoot)).toEqual(before);
	});
});

describe("S3 a failed consolidation is invisible and re-foldable", () => {
	let appended: Array<{ type: string; data: any }>;
	const fakePi = () => {
		appended = [];
		return {
			appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
			on: () => {},
		} as never;
	};
	const droppedEntries = (): number => appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED).length;

	it("worker exit ≠ 0: live memory byte-identical, work generation dropped, batch kept", async () => {
		const { memoryRoot, branch } = seed(cwd, 30);
		const runtime = makeRuntime(cwd, memoryRoot);
		const before = snapshot(memoryRoot);

		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			writeFileSync(join(opts.cwd, "partial.md"), "half-written\n"); // the run's doomed writes
			return { code: 1, signal: null, stderr: "boom" };
		});

		evaluateConsolidatorTrigger(fakePi(), runtime, makeCtx(cwd, branch));
		await runtime.whenConsolidatorIdle();

		// A failed run cannot drain the pool, so the queue re-dispatches until the circuit breaker
		// pauses the pipeline (P0.4) — bounded, never a spin.
		expect(h.spawnWorker.mock.calls.length).toBeGreaterThanOrEqual(1);
		expect(runtime.pipelinePaused).toBe(true);
		expect(droppedEntries()).toBe(0); // batch stays active for the next re-fold
		expect(snapshot(memoryRoot)).toEqual(before); // ...and nothing leaked into live memory
		expect(existsSync(join(memoryRoot, "partial.md"))).toBe(false);
		expect(generationDirs(memoryRoot)).toHaveLength(1); // only the migrated original remains
		expect(runtime.lastPromote).toBeUndefined();
		expect(runtime.lastWorkerError).toContain("exited with code 1");
		expect(runtime.consolidatorInFlight).toBe(false);
		expect(runtime.staging).toBeUndefined();
	});
});

describe("P0.3 barrier abort signal, overflow fast-path, and fallback gap", () => {
	it("aborts wait promptly and returns { cancel: true } when event.signal fires", async () => {
		const { memoryRoot, branch } = seed(cwd, 30);
		const runtime = makeRuntime(cwd, memoryRoot);
		const { handler } = makeHandler(runtime, branch);

		const workerController = new AbortController();
		let abortedWorker = false;
		workerController.signal.addEventListener("abort", () => {
			abortedWorker = true;
		});
		const neverResolves = new Promise<void>(() => {});
		runtime.trackObserverTask(neverResolves);
		runtime.observersInFlight.set("obs-hang", { controller: workerController, coversUpToId: "e1" });

		const eventController = new AbortController();
		const start = Date.now();
		const pending = handler(
			{ preparation: { firstKeptEntryId: "e3", tokensBefore: 1234 }, signal: eventController.signal },
			makeCtx(cwd, branch),
		);
		setTimeout(() => eventController.abort(), 30);
		const result = (await pending) as { cancel?: boolean };
		const elapsed = Date.now() - start;

		expect(result.cancel).toBe(true);
		expect(abortedWorker).toBe(true);
		expect(elapsed).toBeLessThan(500);
		expect(runtime.compactionBarrier).toBe(false);
		runtime.observersInFlight.delete("obs-hang");
		runtime.observerTasks.clear();
	});

	it("on reason === 'overflow', skips worker wait, drain loop, and barrier consolidation, and emits UNOBSERVED WINDOW", async () => {
		const memoryRoot = join(cwd, ".memory", "sess-overflow");
		mkdirSync(memoryRoot, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"observational-memory": {
					chunkTokens: 20,
					tailTokens: 20,
					consolidateAtPoolTokens: 10,
					compactAtContextTokens: 100,
				},
			}),
		);
		const branch: TestEntry[] = [
			rawMessage("e1", "a".repeat(80), { timestamp: "2026-05-02T10:00:00.000Z" }),
			rawMessage("e2", "b".repeat(80), { timestamp: "2026-05-02T10:01:00.000Z" }),
			rawMessage("e3", "c".repeat(80), { timestamp: "2026-05-02T10:02:00.000Z" }),
		];
		const runtime = makeRuntime(cwd, memoryRoot);
		const { handler } = makeHandler(runtime, branch);

		// Simulate a hanging observer in flight.
		runtime.trackObserverTask(new Promise<void>(() => {}));
		runtime.observersInFlight.set("obs-hang", { controller: new AbortController(), coversUpToId: "e1" });

		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e3", tokensBefore: 60 }, reason: "overflow" },
			makeCtx(cwd, branch),
		)) as { compaction?: { summary?: string; firstKeptEntryId?: string } };

		expect(h.spawnWorker).not.toHaveBeenCalled();
		expect(runtime.lastCompactionObserverWait).toBe("skipped");
		expect(result.compaction?.firstKeptEntryId).toBe("e3");
		expect(result.compaction?.summary).toContain("UNOBSERVED WINDOW");
		runtime.observersInFlight.delete("obs-hang");
		runtime.observerTasks.clear();
	});

	it("on overflow, falls back to proposed cutoff if snapped boundary tail is larger than proposed tail", async () => {
		const memoryRoot = join(cwd, ".memory", "sess-overflow-tail");
		mkdirSync(memoryRoot, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"observational-memory": {
					chunkTokens: 20,
					tailTokens: 40,
					consolidateAtPoolTokens: 10_000,
					compactAtContextTokens: 200,
				},
			}),
		);
		const branch: TestEntry[] = [
			rawMessage("e1", "a".repeat(80)),
			observationsRecordedEntry("om-1", {
				observations: [observation("2026-05-02T10:00:01", { content: "early", tokenCount: 5, sourceEntryId: "e1" })],
				coversUpToId: "e1",
			}),
			rawMessage("e2", "b".repeat(80)),
			rawMessage("e3", "c".repeat(80)),
			rawMessage("e4", "d".repeat(80)),
		];
		const runtime = makeRuntime(cwd, memoryRoot);
		const { handler } = makeHandler(runtime, branch);

		const result = (await handler(
			{ preparation: { firstKeptEntryId: "e4", tokensBefore: 80 }, reason: "overflow" },
			makeCtx(cwd, branch),
		)) as { compaction?: { firstKeptEntryId?: string; summary?: string } };

		// Proposed tail (e4) = 20 tok; snapped boundary after e1 would keep e2+e3+e4 = 60 tok > 20.
		expect(result.compaction?.firstKeptEntryId).toBe("e4");
		expect(result.compaction?.summary).toContain("UNOBSERVED WINDOW");
	});
});

describe("P0.4 exact midpoint drain threshold (tailTokens=45k, chunkTokens=30k)", () => {
	function setupMidpointCase(remainingTokens: number) {
		const memoryRoot = join(cwd, ".memory", `sess-mid-${remainingTokens}`);
		mkdirSync(memoryRoot, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"observational-memory": {
					chunkTokens: 30_000,
					tailTokens: 45_000,
					consolidateAtPoolTokens: 100_000,
				},
			}),
		);
		// custom_message uses exact Math.ceil(length / 4) with zero role-framing overhead.
		const branch: TestEntry[] = [
			{
				type: "custom_message",
				id: "e1",
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType: "user_note",
				content: "x".repeat(remainingTokens * 4),
			} as TestEntry,
		];
		const runtime = makeRuntime(cwd, memoryRoot);
		const { handler } = makeHandler(runtime, branch);
		return { runtime, handler, branch };
	}

	it("triggers 0 barrier dispatches at rem=46k and rem=60k", async () => {
		for (const rem of [46_000, 60_000]) {
			h.spawnWorker.mockReset();
			const { runtime, handler, branch } = setupMidpointCase(rem);
			let barrierSpawns = 0;
			h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
				if (opts.env.OM_MEMORY_DIR === runtime.memoryRoot && runtime.compactionBarrier) {
					barrierSpawns += 1;
				}
				return { code: 0, signal: null, stderr: "" };
			});
			await handler({ preparation: { firstKeptEntryId: "e1", tokensBefore: rem } }, makeCtx(cwd, branch));
			expect(barrierSpawns).toBe(0);
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});

	it("triggers 1 barrier dispatch at rem=65k", async () => {
		const { runtime, handler, branch } = setupMidpointCase(65_000);
		let barrierSpawns = 0;
		h.spawnWorker.mockImplementation(async (opts: SpawnOpts) => {
			if (runtime.compactionBarrier) barrierSpawns += 1;
			const resultPath = opts.env.OM_RESULT_PATH!;
			mkdirSync(dirname(resultPath), { recursive: true });
			writeFileSync(
				resultPath,
				JSON.stringify({
					observations: [{ timestamp: "2026-05-02 10:00", content: "drained midpoint", kind: "assertion" }],
				}),
			);
			return { code: 0, signal: null, stderr: "" };
		});
		await handler({ preparation: { firstKeptEntryId: "e1", tokensBefore: 65_000 } }, makeCtx(cwd, branch));
		expect(barrierSpawns).toBe(1);
	});
});
