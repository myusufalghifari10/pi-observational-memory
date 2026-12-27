/**
 * P0.1: `/tree` branch-switch isolation.
 *
 * Navigating branches via `/tree` fires `session_tree`. An observer (or consolidator) dispatched
 * on branch A must have its abort signal fired and its completion discarded silently when the user
 * switches to branch B, so it can never commit a foreign `coversUpToId` or cost onto branch B.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ spawnWorker: vi.fn() }));

vi.mock("../src/spawn/launch.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/spawn/launch.js")>();
	return { ...actual, spawnWorker: h.spawnWorker };
});

import observationalMemory from "../src/index.js";
import { OM_ENABLED, OM_OBSERVATIONS_RECORDED } from "../src/ledger/index.js";
import { rawMessage, type TestEntry } from "./fixtures/session.js";

type EventHandler = (event: unknown, ctx: any) => void;

function makePiHarness() {
	const handlers = new Map<string, EventHandler[]>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const pi = {
		on: (event: string, handler: EventHandler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand: vi.fn(),
		appendEntry: vi.fn((type: string, data: unknown) => {
			appended.push({ type, data });
		}),
	};
	const emit = (event: string, payload: unknown, ctx: any) => {
		for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
	};
	return { pi, appended, emit };
}

function makeCtx(cwd: string, sessionId: string, getBranch: () => TestEntry[], getEntries?: () => TestEntry[]) {
	const setStatus = vi.fn();
	const setWidget = vi.fn();
	const notify = vi.fn();
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: { setStatus, setWidget, notify, theme: { fg: (_c: string, s: string) => s } },
		sessionManager: {
			getBranch,
			getEntries: getEntries ?? getBranch,
			getSessionId: () => sessionId,
			getSessionFile: () => join(cwd, `${sessionId}.jsonl`),
		},
		getContextUsage: () => ({ tokens: 500 }),
	};
}

function enabledEntry(id: string, enabled: boolean): TestEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-12-28T00:00:00.000Z",
		customType: OM_ENABLED,
		data: { enabled },
	} as TestEntry;
}

function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "om-session-tree-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "settings.json"),
		JSON.stringify({ "observational-memory": { chunkTokens: 1, consolidateAtPoolTokens: 100_000 } }),
	);
	h.spawnWorker.mockReset();
});

afterEach(() => {
	rmSync(cwd, { recursive: true, force: true });
});

describe("P0.1 session_tree branch-switch isolation", () => {
	it("aborts an in-flight branch-A observer on /tree and prevents it from committing to branch B", async () => {
		const { pi, appended, emit } = makePiHarness();
		observationalMemory(pi as never);

		const branchA: TestEntry[] = [
			enabledEntry("en-a", true),
			rawMessage("a1", "branch A message long enough to trigger observer"),
		];
		const branchB: TestEntry[] = [
			enabledEntry("en-b", true),
			rawMessage("b1", "branch B message"),
		];
		let activeBranch = branchA;
		const ctx = makeCtx(cwd, "sess-tree-1", () => activeBranch, () => [...branchA, ...branchB]);

		let capturedSignal: AbortSignal | undefined;
		let capturedResultPath: string | undefined;
		let resolveWorker!: (v: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;

		h.spawnWorker.mockImplementation((opts: { env: NodeJS.ProcessEnv; signal?: AbortSignal }) => {
			capturedSignal = opts.signal;
			capturedResultPath = opts.env.OM_RESULT_PATH;
			return new Promise((resolve) => {
				resolveWorker = resolve;
			});
		});

		// Start session on branch A and trigger observer dispatch.
		emit("session_start", {}, ctx);
		emit("turn_end", {}, ctx);
		expect(h.spawnWorker).toHaveBeenCalledTimes(1);
		expect(capturedSignal?.aborted).toBe(false);

		// User switches to branch B via /tree while branch-A observer is still running.
		activeBranch = branchB;
		emit("session_tree", {}, ctx);
		expect(capturedSignal?.aborted).toBe(true);

		// Branch-A observer now finishes with a valid result file and exit code 0.
		if (capturedResultPath) {
			mkdirSync(dirname(capturedResultPath), { recursive: true });
			writeFileSync(
				capturedResultPath,
				JSON.stringify({
					observations: [{ timestamp: "2026-12-28T00:01:00", content: "stale branch A obs", kind: "assertion" }],
				}),
			);
		}
		resolveWorker({ code: 0, signal: null, stderr: "" });
		await flush();

		expect(appended.filter((e) => e.type === OM_OBSERVATIONS_RECORDED)).toHaveLength(0);
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it("re-reads OM_ENABLED from the target branch on session_tree (enabled -> disabled -> enabled)", () => {
		const { pi, emit } = makePiHarness();
		observationalMemory(pi as never);

		const enabledBranch: TestEntry[] = [enabledEntry("e-on", true)];
		const disabledBranch: TestEntry[] = [enabledEntry("e-off", false), rawMessage("d1", "disabled branch msg")];
		let activeBranch = enabledBranch;
		const ctx = makeCtx(cwd, "sess-tree-2", () => activeBranch);

		emit("session_start", {}, ctx);
		expect(ctx.ui.setStatus).toHaveBeenCalled();

		// Switch to a branch where OM is disabled: status detaches and observers do not dispatch.
		activeBranch = disabledBranch;
		h.spawnWorker.mockResolvedValue({ code: 0, signal: null, stderr: "" });
		emit("session_tree", {}, ctx);
		emit("turn_end", {}, ctx);
		expect(h.spawnWorker).not.toHaveBeenCalled();

		// Switch back to an enabled branch with unobserved content: OM re-attaches and dispatches.
		activeBranch = [enabledEntry("e-on-2", true), rawMessage("x1", "enabled branch msg triggers observer")];
		emit("session_tree", {}, ctx);
		emit("turn_end", {}, ctx);
		expect(h.spawnWorker).toHaveBeenCalledTimes(1);
	});
});
