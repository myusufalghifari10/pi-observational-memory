import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => ({ spawnWorker: vi.fn() }));
vi.mock("../src/spawn/launch.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/spawn/launch.js")>();
	return { ...actual, spawnWorker: spawnMock.spawnWorker };
});

const pathsMock = vi.hoisted(() => ({ beginStagingOverride: undefined as ((root: string) => import("../src/memory/paths.js").StagingRoots) | undefined }));
vi.mock("../src/memory/paths.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/memory/paths.js")>();
	return {
		...actual,
		beginStaging: (liveRoot: string) =>
			pathsMock.beginStagingOverride ? pathsMock.beginStagingOverride(liveRoot) : actual.beginStaging(liveRoot),
	};
});

import { registerConsolidatorTools } from "../agent/consolidator/tools.js";
import { CONSOLIDATOR_SYSTEM } from "../agent/consolidator/prompt.js";
import { buildConsolidatorPrompt, evaluateConsolidatorTrigger } from "../src/hooks/consolidator-trigger.js";
import { OM_OBSERVATIONS_DROPPED } from "../src/ledger/index.js";
import { hasDurableChanges, snapshotDurableTree } from "../src/memory/paths.js";
import { Runtime } from "../src/runtime.js";
import { buildWorkerEnv } from "../src/spawn/launch.js";
import { observation, observationsRecordedEntry, rawMessage, type TestEntry } from "./fixtures/session.js";

describe("P1.4 consolidator duties (prompt)", () => {
	it("declares all seven STATE.md section headings, in plan order", () => {
		const headings = [
			"## Goal",
			"## Constraints",
			"## Plan",
			"## Done",
			"## Blocked",
			"## Next",
			"## Open loops",
		];
		let last = -1;
		for (const heading of headings) {
			const idx = CONSOLIDATOR_SYSTEM.indexOf(heading);
			expect(idx, `missing STATE heading: ${heading}`).toBeGreaterThan(-1);
			expect(idx, `STATE heading out of order: ${heading}`).toBeGreaterThan(last);
			last = idx;
		}
	});

	it("carries the DEATHS.md line convention and the rejected:-routing rule", () => {
		expect(CONSOLIDATOR_SYSTEM).toContain(
			"- rejected: <approach> because <reason> (verify: <path[#symbol]>)",
		);
		expect(CONSOLIDATOR_SYSTEM).toContain('starts with "rejected:"');
		// JOURNEY rules must stay untouched (plan: JOURNEY rules unchanged).
		expect(CONSOLIDATOR_SYSTEM).toContain("STRICTLY DESCRIPTIVE");
	});

	it("documents strats/ authoring with cue/summary/command front-matter and ~2000 token STATE.md target", () => {
		expect(CONSOLIDATOR_SYSTEM).toContain("strats/");
		expect(CONSOLIDATOR_SYSTEM).toContain("cue:");
		expect(CONSOLIDATOR_SYSTEM).toContain("summary:");
		expect(CONSOLIDATOR_SYSTEM).toContain("command:");
		expect(CONSOLIDATOR_SYSTEM).toContain("target ~2000 tokens");
	});

	it("buildConsolidatorPrompt includes existing strats when present", async () => {
		const dir = mkdtempSync(join(tmpdir(), "om-cons-prompt-"));
		try {
			const memoryRoot = join(dir, ".memory", "sess-1");
			const tools = new Map<string, any>();
			registerConsolidatorTools({ registerTool: (def: any) => tools.set(def.name, def) } as never, memoryRoot);
			await tools.get("write").execute("1", {
				path: "strats/deploy.md",
				content: "---\nid: deploy\ntitle: Deploy\ncue: ship it\nsummary: release checklist\ncommand: ./deploy.sh\n---\nSteps.\n",
			});
			const prompt = buildConsolidatorPrompt(
				memoryRoot,
				[{ timestamp: "2026-09-25T10:00:00", content: "strat: deploy -> ship it", tokenCount: 8, kind: "strat" }],
				3500,
			);
			expect(prompt).toContain("CURRENT STRATS");
			expect(prompt).toContain("ship it — release checklist");
			expect(prompt).toContain("deploy.md");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("buildConsolidatorPrompt inlines STATE.md and DEATHS.md when present", () => {
		const dir = mkdtempSync(join(tmpdir(), "om-cons-state-deaths-"));
		try {
			const memoryRoot = join(dir, ".memory", "sess-1");
			mkdirSync(memoryRoot, { recursive: true });
			writeFileSync(join(memoryRoot, "STATE.md"), "## Goal\nShip v4\n## Next\n- Verify tests\n");
			writeFileSync(join(memoryRoot, "DEATHS.md"), "- rejected: old cache because stale reads (verify: src/cache.ts)\n");
			const prompt = buildConsolidatorPrompt(
				memoryRoot,
				[{ timestamp: "2026-09-25T10:00:00", content: "fact", tokenCount: 4, kind: "assertion" }],
				3500,
			);
			expect(prompt).toContain("CURRENT STATE (.memory/STATE.md: live task state)");
			expect(prompt).toContain("## Goal\nShip v4\n## Next\n- Verify tests");
			expect(prompt).toContain("CURRENT DEATHS (.memory/DEATHS.md: rejected approaches; append only)");
			expect(prompt).toContain("- rejected: old cache because stale reads (verify: src/cache.ts)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("buildConsolidatorPrompt uses explicit empty placeholders when STATE.md and DEATHS.md are absent", () => {
		const dir = mkdtempSync(join(tmpdir(), "om-cons-empty-sd-"));
		try {
			const memoryRoot = join(dir, ".memory", "sess-1");
			mkdirSync(memoryRoot, { recursive: true });
			const prompt = buildConsolidatorPrompt(
				memoryRoot,
				[{ timestamp: "2026-09-25T10:00:00", content: "fact", tokenCount: 4, kind: "assertion" }],
				3500,
			);
			expect(prompt).toContain("(empty: no state yet; create one with all 7 required headings)");
			expect(prompt).toContain("(empty: no rejected approaches yet)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("P0.2 consolidator write-verification gate", () => {
	beforeEach(() => {
		spawnMock.spawnWorker.mockReset();
	});

	it("snapshotDurableTree hashes durable files while skipping dot-prefixed entries and INDEX.md", () => {
		const dir = mkdtempSync(join(tmpdir(), "om-snap-"));
		try {
			mkdirSync(join(dir, ".runs"), { recursive: true });
			mkdirSync(join(dir, "strats"), { recursive: true });
			writeFileSync(join(dir, ".runs", "r1.cost.json"), '{"costUsd":1}');
			writeFileSync(join(dir, "INDEX.md"), "# index\n");
			writeFileSync(join(dir, "STATE.md"), "## Goal\nInitial\n");
			writeFileSync(join(dir, "strats", "build.md"), "steps\n");

			const before = snapshotDurableTree(dir);
			expect([...before.keys()].sort()).toEqual(["STATE.md", "strats/build.md"]);
			expect(hasDurableChanges(before, snapshotDurableTree(dir))).toBe(false);

			// Ignored files must not count as durable changes.
			writeFileSync(join(dir, "INDEX.md"), "# changed index\n");
			writeFileSync(join(dir, ".runs", "r2.cost.json"), '{"costUsd":2}');
			expect(hasDurableChanges(before, snapshotDurableTree(dir))).toBe(false);

			// Durable file modification, addition, and deletion must count.
			writeFileSync(join(dir, "STATE.md"), "## Goal\nUpdated\n");
			expect(hasDurableChanges(before, snapshotDurableTree(dir))).toBe(true);

			const modified = snapshotDurableTree(dir);
			writeFileSync(join(dir, "topic.md"), "new topic\n");
			expect(hasDurableChanges(modified, snapshotDurableTree(dir))).toBe(true);

			const added = snapshotDurableTree(dir);
			rmSync(join(dir, "topic.md"));
			expect(hasDurableChanges(added, snapshotDurableTree(dir))).toBe(true); // deletion counts as a change
			expect(hasDurableChanges(modified, snapshotDurableTree(dir))).toBe(false); // back to modified snapshot
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects exit 0 with zero durable writes when staged:true (leaves live untouched and batch un-tombstoned)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "om-p02-staged-"));
		try {
			const memoryRoot = join(dir, ".memory", "sess-1");
			mkdirSync(memoryRoot, { recursive: true });
			writeFileSync(join(memoryRoot, "STATE.md"), "## Goal\nOriginal\n");
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(
				join(dir, ".pi", "settings.json"),
				JSON.stringify({ "observational-memory": { consolidateAtPoolTokens: 20, poolTargetTokens: 10 } }),
			);
			const branch: TestEntry[] = [
				rawMessage("e1", "hello"),
				observationsRecordedEntry("e2", {
					observations: [
						observation("2026-05-02T10:00:01", { content: "one", tokenCount: 20, kind: "assertion", sourceEntryId: "e1" }),
						observation("2026-05-02T10:00:02", { content: "two", tokenCount: 20, kind: "event", sourceEntryId: "e1" }),
					],
					coversUpToId: "e1",
				}),
			];

			const runtime = new Runtime();
			runtime.enabled = true;
			runtime.memoryRoot = memoryRoot;
			runtime.ensureConfig(dir);
			const appended: Array<{ type: string; data: unknown }> = [];
			const pi = { appendEntry: (type: string, data: unknown) => appended.push({ type, data }), on: () => {} } as never;
			const ctx = {
				hasUI: false,
				sessionManager: { getBranch: () => branch, getEntries: () => branch },
				getContextUsage: () => ({ tokens: null }),
			};

			// Exit 0 without writing any durable file into opts.cwd (only touching INDEX.md or nothing).
			spawnMock.spawnWorker.mockImplementation(async (opts: { cwd: string }) => {
				if (spawnMock.spawnWorker.mock.calls.length > 5) {
					throw new Error("unexpected loop");
				}
				writeFileSync(join(opts.cwd, "INDEX.md"), "# decoy index\n");
				return { code: 0, signal: null, stderr: "" };
			});

			evaluateConsolidatorTrigger(pi, runtime, ctx);
			await runtime.whenConsolidatorIdle();

			expect(runtime.lastConsolidation?.ok).toBe(false);
			expect(runtime.lastWorkerError).toContain("without modifying any durable memory files");
			expect(appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED)).toHaveLength(0);
			expect(readFileSync(join(memoryRoot, "STATE.md"), "utf-8")).toBe("## Goal\nOriginal\n");
			expect(runtime.staging).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects exit 0 with zero durable writes when staged:false (in-place fallback leaves batch un-tombstoned)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "om-p02-inplace-"));
		try {
			const memoryRoot = join(dir, ".memory", "sess-1");
			mkdirSync(memoryRoot, { recursive: true });
			writeFileSync(join(memoryRoot, "STATE.md"), "## Goal\nOriginal\n");
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(
				join(dir, ".pi", "settings.json"),
				JSON.stringify({ "observational-memory": { consolidateAtPoolTokens: 20, poolTargetTokens: 10 } }),
			);
			const branch: TestEntry[] = [
				rawMessage("e1", "hello"),
				observationsRecordedEntry("e2", {
					observations: [
						observation("2026-05-02T10:00:01", { content: "one", tokenCount: 20, kind: "assertion", sourceEntryId: "e1" }),
						observation("2026-05-02T10:00:02", { content: "two", tokenCount: 20, kind: "event", sourceEntryId: "e1" }),
					],
					coversUpToId: "e1",
				}),
			];

			const runtime = new Runtime();
			runtime.enabled = true;
			runtime.memoryRoot = memoryRoot;
			runtime.ensureConfig(dir);
			vi.spyOn(runtime, "beginStaging").mockReturnValue({ live: memoryRoot, work: memoryRoot, staged: false });

			const appended: Array<{ type: string; data: unknown }> = [];
			const pi = { appendEntry: (type: string, data: unknown) => appended.push({ type, data }), on: () => {} } as never;
			const ctx = {
				hasUI: false,
				sessionManager: { getBranch: () => branch, getEntries: () => branch },
				getContextUsage: () => ({ tokens: null }),
			};

			spawnMock.spawnWorker.mockImplementation(async () => {
				if (spawnMock.spawnWorker.mock.calls.length > 5) {
					throw new Error("unexpected loop");
				}
				return { code: 0, signal: null, stderr: "" };
			});

			evaluateConsolidatorTrigger(pi, runtime, ctx);
			await runtime.whenConsolidatorIdle();

			expect(runtime.lastConsolidation?.ok).toBe(false);
			expect(runtime.lastWorkerError).toContain("without modifying any durable memory files");
			expect(appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED)).toHaveLength(0);
			expect(readFileSync(join(memoryRoot, "STATE.md"), "utf-8")).toBe("## Goal\nOriginal\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("commits staged:false in-place consolidation when durable files are written", async () => {
		const dir = mkdtempSync(join(tmpdir(), "om-inplace-happy-"));
		try {
			const memoryRoot = join(dir, ".memory", "sess-1");
			mkdirSync(memoryRoot, { recursive: true });
			writeFileSync(join(memoryRoot, "STATE.md"), "## Goal\nOriginal\n");
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(
				join(dir, ".pi", "settings.json"),
				JSON.stringify({ "observational-memory": { consolidateAtPoolTokens: 20, poolTargetTokens: 10 } }),
			);
			const branch: TestEntry[] = [
				rawMessage("e1", "hello"),
				observationsRecordedEntry("e2", {
					observations: [
						observation("2026-05-02T10:00:01", { content: "one", tokenCount: 20, kind: "assertion", sourceEntryId: "e1" }),
						observation("2026-05-02T10:00:02", { content: "two", tokenCount: 20, kind: "event", sourceEntryId: "e1" }),
					],
					coversUpToId: "e1",
				}),
			];

			pathsMock.beginStagingOverride = (live) => ({ live, work: live, staged: false });
			const runtime = new Runtime();
			runtime.enabled = true;
			runtime.memoryRoot = memoryRoot;
			runtime.ensureConfig(dir);

			const appended: Array<{ type: string; data: unknown }> = [];
			const pi = {
				appendEntry: (type: string, data: unknown) => {
					appended.push({ type, data });
					if (type === OM_OBSERVATIONS_DROPPED) {
						branch.push({
							type: "custom",
							id: `drop-${appended.length}`,
							parentId: branch[branch.length - 1]?.id ?? null,
							timestamp: "2026-05-02T10:01:00Z",
							customType: type,
							data,
						} as TestEntry);
					}
				},
				on: () => {},
			} as never;
			const ctx = {
				hasUI: false,
				sessionManager: { getBranch: () => branch, getEntries: () => branch },
				getContextUsage: () => ({ tokens: null }),
			};

			spawnMock.spawnWorker.mockImplementation(async (opts: { cwd: string }) => {
				writeFileSync(join(opts.cwd, "STATE.md"), "## Goal\nUpdated in place\n");
				return { code: 0, signal: null, stderr: "" };
			});

			evaluateConsolidatorTrigger(pi, runtime, ctx);
			await runtime.whenConsolidatorIdle();

			expect(runtime.lastConsolidation?.ok, runtime.lastWorkerError).toBe(true);
			expect(appended.filter((e) => e.type === OM_OBSERVATIONS_DROPPED)).toHaveLength(1);
			expect(readFileSync(join(memoryRoot, "STATE.md"), "utf-8")).toBe("## Goal\nUpdated in place\n");
			expect(runtime.staging).toBeUndefined();
		} finally {
			pathsMock.beginStagingOverride = undefined;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("P4.4 death clustering (prompt)", () => {
	it("instructs merging same-subject rejections into ONE grouped line", () => {
		expect(CONSOLIDATOR_SYSTEM).toContain("CLUSTERING (grouped edges)");
		expect(CONSOLIDATOR_SYSTEM).toContain("merge them into ONE grouped line");
		expect(CONSOLIDATOR_SYSTEM).toContain("instead of one line per attempt");
	});

	it("pins the grouped-edge example shape: - rejected prefix, shared cause, optional verify", () => {
		expect(CONSOLIDATOR_SYSTEM).toContain(
			"- rejected: 3 approaches in auth/ — all because <the surviving reason> (verify: <path[#symbol]>)",
		);
	});

	it("states the acceptance: the 'because' survives, not the log", () => {
		expect(CONSOLIDATOR_SYSTEM).toContain('The "because" survives, not the log');
		expect(CONSOLIDATOR_SYSTEM).toContain("drop the per-attempt history");
	});

	it("keeps the grouped line parseable (the '- rejected:' prefix shape) and never merges distinct causes", () => {
		expect(CONSOLIDATOR_SYSTEM).toContain("'- rejected:' prefix");
		expect(CONSOLIDATOR_SYSTEM).toContain("one parseable entry");
		expect(CONSOLIDATOR_SYSTEM).toContain("Never group rejections whose causes differ");
	});

	it("preserves the P0.11 tool-call hardening and the base DEATHS convention (no regression)", () => {
		expect(CONSOLIDATOR_SYSTEM).toContain("standard mechanism only");
		expect(CONSOLIDATOR_SYSTEM).toContain(
			"- rejected: <approach> because <reason> (verify: <path[#symbol]>)",
		);
	});
});

	describe("buildWorkerEnv(consolidator)", () => {
	it("sets role, run id, and the .memory sandbox root", () => {
		const env = buildWorkerEnv("consolidator", { sandboxRoot: "/proj/.memory/sess-1", runId: "c1" });
		expect(env.OM_WORKER).toBe("consolidator");
		expect(env.OM_RUN_ID).toBe("c1");
		expect(env.OM_MEMORY_DIR).toBe("/proj/.memory/sess-1");
	});

	it("keeps .runs/ IPC on ipcRoot while the sandbox points at a staging generation", () => {
		const env = buildWorkerEnv("consolidator", {
			sandboxRoot: "/proj/.memory/sess-1.g2",
			ipcRoot: "/proj/.memory/sess-1",
			runId: "c2",
		});
		expect(env.OM_MEMORY_DIR).toBe("/proj/.memory/sess-1.g2");
		expect(env.OM_COST_PATH).toBe("/proj/.memory/sess-1/.runs/c2.cost.json");
		expect(env.OM_RESULT_PATH).toBe("/proj/.memory/sess-1/.runs/c2.result.json");
	});
});

describe("registerConsolidatorTools (scoped to .memory/)", () => {
	let cwd: string;
	let memoryRoot: string;
	let tools: Map<string, any>;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "om-cons-tools-"));
		memoryRoot = join(cwd, ".memory");
		tools = new Map();
		const fakePi = { registerTool: (def: any) => tools.set(def.name, def) } as any;
		registerConsolidatorTools(fakePi, memoryRoot);
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("registers the scoped tool belt (no terminal report tool)", () => {
		expect([...tools.keys()].sort()).toEqual(["edit", "grep", "ls", "read", "write"].sort());
	});

	it("write then read a topic file", async () => {
		const res = await tools.get("write").execute("1", { path: "auth.md", content: "---\nid: auth\n---\nbody" });
		expect(res.content[0].text).toContain("Wrote auth.md");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("body");
		const read = await tools.get("read").execute("2", { path: "auth.md" });
		expect(read.content[0].text).toContain("body");
	});

	it("refuses to write or edit INDEX.md", async () => {
		const w = await tools.get("write").execute("1", { path: "INDEX.md", content: "x" });
		expect(w.content[0].text).toContain("generated automatically");
		expect(existsSync(join(memoryRoot, "INDEX.md"))).toBe(false);
	});

	it("tools allow STATE.md and DEATHS.md writes and edits", async () => {
		const w1 = await tools.get("write").execute("1", { path: "STATE.md", content: "## Goal\nx" });
		expect(w1.content[0].text).toContain("Wrote STATE.md");
		expect(existsSync(join(memoryRoot, "STATE.md"))).toBe(true);
		const e1 = await tools.get("edit").execute("2", { path: "STATE.md", oldText: "x", newText: "y" });
		expect(e1.content[0].text).toContain("Edited");
		const w2 = await tools.get("write").execute("3", {
			path: "DEATHS.md",
			content: "- rejected: X because Y (verify: src/a.ts#f)",
		});
		expect(w2.content[0].text).toContain("Wrote DEATHS.md");
		expect(readFileSync(join(memoryRoot, "DEATHS.md"), "utf-8")).toContain("rejected: X");
	});

	it("still forbids INDEX.md writes and edits alongside the new files", async () => {
		const w = await tools.get("write").execute("1", { path: "INDEX.md", content: "x" });
		expect(w.content[0].text).toContain("generated automatically");
		const e = await tools.get("edit").execute("2", { path: "INDEX.md", oldText: "x", newText: "y" });
		expect(e.content[0].text).toContain("generated automatically");
		expect(existsSync(join(memoryRoot, "INDEX.md"))).toBe(false);
	});

	it("rejects paths that escape .memory/", async () => {
		const r = await tools.get("write").execute("1", { path: "../escape.md", content: "x" });
		expect(r.content[0].text).toContain("escapes .memory/");
		expect(existsSync(join(cwd, "escape.md"))).toBe(false);
	});

	it("normalizes a .memory/-prefixed path to the sandbox root (no nested .memory/)", async () => {
		const res = await tools.get("write").execute("1", { path: ".memory/auth.md", content: "prefixed write" });
		expect(res.content[0].text).toContain("Wrote");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("prefixed write");
		expect(existsSync(join(memoryRoot, ".memory", "auth.md"))).toBe(false);
		const read = await tools.get("read").execute("2", { path: "./.memory/auth.md" });
		expect(read.content[0].text).toContain("prefixed write");
	});

	it("still blocks INDEX.md through a .memory/ prefix", async () => {
		const w = await tools.get("write").execute("1", { path: ".memory/INDEX.md", content: "x" });
		expect(w.content[0].text).toContain("generated automatically");
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("edit replaces an exact unique substring and rejects ambiguous matches", async () => {
		await tools.get("write").execute("1", { path: "t.md", content: "alpha beta alpha" });
		const ambiguous = await tools.get("edit").execute("2", { path: "t.md", oldText: "alpha", newText: "X" });
		expect(ambiguous.content[0].text).toContain("ambiguous");
		const ok = await tools.get("edit").execute("3", { path: "t.md", oldText: "beta", newText: "BETA" });
		expect(ok.content[0].text).toContain("Edited");
		expect(readFileSync(join(memoryRoot, "t.md"), "utf-8")).toBe("alpha BETA alpha");
	});

	it("ls and grep operate within .memory/", async () => {
		await tools.get("write").execute("1", { path: "auth.md", content: "uses JWT tokens" });
		await tools.get("write").execute("2", { path: "deploy.md", content: "uses fly.io" });
		const ls = await tools.get("ls").execute("3", {});
		expect(ls.content[0].text.split("\n").sort()).toEqual(["auth.md", "deploy.md"]);
		const grep = await tools.get("grep").execute("4", { pattern: "JWT" });
		expect(grep.content[0].text).toContain("auth.md:1");
	});
});
