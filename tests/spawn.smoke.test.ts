import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	AGENT_EXTENSION_PATH,
	buildWorkerArgv,
	buildWorkerEnv,
	modelArg,
	resolveProviderExtensionPaths,
	spawnWorker,
} from "../src/spawn/launch.js";
import { readObserverResult, runResultPath, runsDir, writeObserverResult } from "../src/spawn/runs.js";
import { registerObserverTool } from "../agent/observer/tool.js";

describe("launch argv + env", () => {
	const model = { provider: "anthropic" as const, id: "claude-sonnet-4-6", thinking: "low" as const };

	it("builds the headless yt-edit-style flag set", () => {
		const argv = buildWorkerArgv({ model, sessionName: "om-observer-x", kickoffPrompt: "go" });
		expect(argv).toContain("--no-extensions");
		expect(argv).toContain("--no-builtin-tools");
		expect(argv).toContain("--no-skills");
		expect(argv).toContain("--no-prompt-templates");
		expect(argv).toContain("--no-context-files");
		expect(argv[argv.indexOf("--model") + 1]).toBe("anthropic/claude-sonnet-4-6");
		expect(argv[argv.indexOf("--thinking") + 1]).toBe("low");
		expect(argv[argv.indexOf("-e") + 1]).toBe(AGENT_EXTENSION_PATH);
		expect(argv[argv.indexOf("-n") + 1]).toBe("om-observer-x");
		expect(argv[argv.indexOf("-p") + 1]).toBe("go");
		expect(AGENT_EXTENSION_PATH.endsWith("/agent/index.ts")).toBe(true);
	});

	it("strips NUL bytes from the kickoff prompt (spawn rejects argv containing them)", () => {
		const argv = buildWorkerArgv({ model, sessionName: "n", kickoffPrompt: "a\u0000b\u0000c" });
		expect(argv[argv.indexOf("-p") + 1]).toBe("abc");
	});

	it("omits --thinking when no level is configured", () => {
		const argv = buildWorkerArgv({ model: { provider: "x", id: "y" }, sessionName: "n", kickoffPrompt: "p" });
		expect(argv).not.toContain("--thinking");
	});

	it("passes provider extensions via -e after the worker extension and deduplicates", () => {
		const providerExt = "/fake/extensions/mirage-provider/index.ts";
		const argv = buildWorkerArgv({
			model: { provider: "mirage", id: "gemini-helium-xhigh", thinking: "medium" },
			sessionName: "om-observer-m",
			kickoffPrompt: "go",
			providerExtensionPaths: [AGENT_EXTENSION_PATH, providerExt, providerExt],
		});
		const eArgs: string[] = [];
		for (let i = 0; i < argv.length - 1; i++) {
			if (argv[i] === "-e") eArgs.push(argv[i + 1]!);
		}
		expect(eArgs).toEqual([AGENT_EXTENSION_PATH, providerExt]);
	});

	it("discovers extension-registered providers from agentDir extensions and settings.json without duplicates", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "om-agent-dir-"));
		try {
			const mirageDir = join(agentDir, "extensions", "mirage-provider");
			const otherDir = join(agentDir, "extensions", "unrelated-ext");
			const customDir = join(agentDir, "custom-ext");
			mkdirSync(mirageDir, { recursive: true });
			mkdirSync(otherDir, { recursive: true });
			mkdirSync(customDir, { recursive: true });

			const mirageEntry = join(mirageDir, "index.ts");
			const otherEntry = join(otherDir, "index.ts");
			const customEntry = join(customDir, "oasis.ts");

			writeFileSync(mirageEntry, `export default function (pi) { pi.registerProvider("mirage", { api: "mirage-mcp" }); }`);
			writeFileSync(otherEntry, `export default function (pi) { pi.registerCommand("noop", {}); }`);
			writeFileSync(customEntry, `export default function (pi) { pi.registerProvider('oasis', { api: 'openai' }); }`);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ extensions: [mirageEntry, customEntry] }),
			);

			expect(resolveProviderExtensionPaths("mirage", { agentDir })).toEqual([mirageEntry]);
			expect(resolveProviderExtensionPaths("oasis", { agentDir })).toEqual([customEntry]);
			expect(resolveProviderExtensionPaths("anthropic", { agentDir })).toEqual([]);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("formats the model arg as provider/id", () => {
		expect(modelArg(model)).toBe("anthropic/claude-sonnet-4-6");
	});

	it("sets the worker IPC env vars", () => {
		const memoryRoot = "/proj/.memory/sess-1";
		const env = buildWorkerEnv("observer", { sandboxRoot: memoryRoot, runId: "r1" });
		expect(env.OM_WORKER).toBe("observer");
		expect(env.OM_RUN_ID).toBe("r1");
		// Chunk travels as the `pi -p` prompt (recorded user message), not via env/file.
		expect(env.OM_CHUNK_PATH).toBeUndefined();
		expect(env.OM_RESULT_PATH).toBe(runResultPath(memoryRoot, "r1"));
		expect(env.OM_MEMORY_DIR).toBe(memoryRoot);
	});

	it("resolves run paths under the session memory root's .runs", () => {
		expect(runsDir("/proj/.memory/sess-1")).toBe("/proj/.memory/sess-1/.runs");
	});

	it("pipes the -p prompt via stdin so >128 KiB prompts (30k-45k tokens) never fail with spawn E2BIG", async () => {
		const dir = mkdtempSync(join(tmpdir(), "om-e2big-"));
		try {
			// 200 KB prompt (~50,000 tokens), well above Linux MAX_ARG_STRLEN (131,072 bytes).
			const hugePrompt = "chunk-line-".repeat(20_000);
			const outPath = join(dir, "stdin-len.txt");
			const stubPath = join(dir, "worker-stub.cjs");
			writeFileSync(
				stubPath,
				`let n = 0;
process.stdin.on("data", (c) => { n += c.length; });
process.stdin.on("end", () => {
	require("node:fs").writeFileSync(${JSON.stringify(outPath)}, String(n) + ":" + process.argv.slice(2).join(","));
	process.exit(0);
});`,
				"utf-8",
			);
			const exit = await spawnWorker({
				argv: [process.execPath, stubPath, "-n", "om-test", "-p", hugePrompt],
				cwd: dir,
				env: process.env,
			});
			expect(exit.code).toBe(0);
			expect(exit.stderr).toBe("");
			const recorded = readFileSync(outPath, "utf-8");
			expect(recorded).toBe(`${Buffer.byteLength(hugePrompt, "utf8")}:-n,om-test,-p`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("kills a hanging worker after timeoutMs with non-zero exit and timeout stderr", async () => {
		const dir = mkdtempSync(join(tmpdir(), "om-timeout-"));
		try {
			const stubPath = join(dir, "hang-stub.cjs");
			writeFileSync(stubPath, `setInterval(() => {}, 10_000);\n`, "utf-8");
			const start = Date.now();
			const exit = await spawnWorker({
				argv: [process.execPath, stubPath],
				cwd: dir,
				env: process.env,
				timeoutMs: 120,
			});
			const elapsed = Date.now() - start;
			expect(elapsed).toBeLessThan(3000);
			expect(exit.code).not.toBe(0);
			expect(exit.stderr).toContain("worker timed out after 120ms");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("escalates to SIGKILL when a timed-out worker ignores SIGTERM", async () => {
		const dir = mkdtempSync(join(tmpdir(), "om-sigkill-"));
		try {
			const stubPath = join(dir, "ignore-sigterm.cjs");
			writeFileSync(
				stubPath,
				`process.on("SIGTERM", () => {});\nsetInterval(() => {}, 10_000);\n`,
				"utf-8",
			);
			const start = Date.now();
			const exit = await spawnWorker({
				argv: [process.execPath, stubPath],
				cwd: dir,
				env: process.env,
				timeoutMs: 100,
				killGraceMs: 100,
			});
			const elapsed = Date.now() - start;
			expect(elapsed).toBeLessThan(2000);
			expect(exit.signal).toBe("SIGKILL");
			expect(exit.code).not.toBe(0);
			expect(exit.stderr).toContain("worker timed out after 100ms");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("observer result IPC round-trip", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "om-runs-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes and reads back valid observations, dropping malformed ones", () => {
		const path = join(dir, "r.result.json");
		writeObserverResult(path, {
			observations: [
				{ timestamp: "2026-06-25 14:30", content: "ok" },
				{ timestamp: "2026-06-25 14:31", content: "  " }, // dropped: blank content
			],
		});
		const result = readObserverResult(path);
		expect(result.observations).toEqual([{ timestamp: "2026-06-25 14:30", content: "ok" }]);
	});

	it("throws on a result file missing the observations array", () => {
		const path = join(dir, "bad.result.json");
		writeFileSync(path, JSON.stringify({ nope: true }));
		expect(() => readObserverResult(path)).toThrow();
	});
});

describe("registerObserverTool", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "om-tool-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes an empty result file on registration and accumulates across calls", async () => {
		const path = join(dir, "r.result.json");
		let tool: any;
		const fakePi = { registerTool: (def: any) => (tool = def) } as any;

		registerObserverTool(fakePi, path);
		expect(readObserverResult(path).observations).toEqual([]);

		await tool.execute("id1", { observations: [{ timestamp: "2026-06-25 14:30", content: "first" }] });
		await tool.execute("id2", {
			observations: [
				{ timestamp: "2026-06-25 14:30", content: "first" }, // duplicate
				{ timestamp: "2026-06-25 14:31", content: "second" },
			],
		});

		expect(readObserverResult(path).observations).toEqual([
			{ timestamp: "2026-06-25 14:30", content: "first", kind: "event" },
			{ timestamp: "2026-06-25 14:31", content: "second", kind: "event" },
		]);
	});
});
