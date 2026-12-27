/**
 * Subprocess worker launch — the yt-edit `pi -e <ext> -p` pattern (L2).
 *
 * NOT the subagents extension: that uses `--no-session --mode json`, which would defeat
 * decision 11's requirement that every worker be an ordinary recorded GLOBAL session. We
 * spawn a plain headless `pi` with no `--session-dir`, so the run is recorded under the
 * project path in `~/.pi/agent/sessions` and is openable in the session browser.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConfiguredModel } from "../config.js";
import { runCostPath, runResultPath } from "./runs.js";

/** Repo root = two levels up from src/spawn/. The shared agent extension lives at agent/index.ts. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const AGENT_EXTENSION_PATH = join(REPO_ROOT, "agent", "index.ts");

export function modelArg(model: ConfiguredModel): string {
	return `${model.provider}/${model.id}`;
}

/** Resolve the `pi` entry point (subagents' trick), falling back to `pi` on PATH. */
export function resolvePiBinary(): { command: string; baseArgs: string[] } {
	const entry = process.argv[1];
	if (entry) {
		try {
			const realEntry = realpathSync(entry);
			if (/\.(?:mjs|cjs|js)$/i.test(realEntry)) {
				return { command: process.execPath, baseArgs: [realEntry] };
			}
		} catch {
			// fall through
		}
	}
	return { command: "pi", baseArgs: [] };
}

const EXT_FILE_RE = /\.(?:ts|js|mjs|cjs)$/i;
const INDEX_FILES = ["index.ts", "index.js", "index.mjs", "index.cjs"] as const;
const MAX_EXTENSION_SCAN_BYTES = 2 * 1024 * 1024;

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function canonicalPath(filePath: string): string {
	try {
		return realpathSync(filePath);
	} catch {
		return resolve(filePath);
	}
}

function resolveExtensionEntrypoints(targetPath: string): string[] {
	if (!existsSync(targetPath)) return [];
	let st;
	try {
		st = statSync(targetPath);
	} catch {
		return [];
	}
	if (st.isFile()) return EXT_FILE_RE.test(targetPath) ? [targetPath] : [];
	if (!st.isDirectory()) return [];

	const pkgPath = join(targetPath, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { pi?: { extensions?: unknown } };
			if (Array.isArray(pkg.pi?.extensions)) {
				const entries = pkg.pi.extensions
					.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
					.map((item) => resolve(targetPath, item))
					.filter((entry) => existsSync(entry));
				if (entries.length > 0) return entries;
			}
		} catch {
			// fall through to index.* lookup
		}
	}

	for (const indexFile of INDEX_FILES) {
		const candidate = join(targetPath, indexFile);
		if (existsSync(candidate)) return [candidate];
	}
	return [];
}

function fileRegistersProvider(filePath: string, provider: string): boolean {
	try {
		const st = statSync(filePath);
		if (!st.isFile() || st.size > MAX_EXTENSION_SCAN_BYTES) return false;
		const content = readFileSync(filePath, "utf-8");
		const escaped = escapeRegex(provider);
		const namedRe = new RegExp(`\\bregisterProvider\\s*\\(\\s*["'\`]${escaped}["'\`]`);
		if (namedRe.test(content)) return true;
		const objectRe = new RegExp(
			`\\bregister(?:Native)?Provider\\s*\\(\\s*\\{[\\s\\S]{0,240}?\\bid\\s*:\\s*["'\`]${escaped}["'\`]`,
		);
		return objectRe.test(content);
	} catch {
		return false;
	}
}

function extensionRegistersProvider(entryPath: string, provider: string, extensionsRoot: string): boolean {
	if (fileRegistersProvider(entryPath, provider)) return true;
	const parentDir = dirname(entryPath);
	if (canonicalPath(parentDir) === canonicalPath(extensionsRoot)) return false;
	const dirName = basename(parentDir).toLowerCase();
	const target = provider.toLowerCase();
	if (dirName !== target && dirName !== `${target}-provider` && dirName !== `pi-${target}`) {
		return false;
	}
	try {
		for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
			if (!entry.isFile() || !EXT_FILE_RE.test(entry.name)) continue;
			const sibling = join(parentDir, entry.name);
			if (canonicalPath(sibling) === canonicalPath(entryPath)) continue;
			if (fileRegistersProvider(sibling, provider)) return true;
		}
	} catch {
		// ignore unreadable directory
	}
	return false;
}

/**
 * Workers spawn with `--no-extensions` to keep ambient tools/hooks out, which also drops
 * extension-registered providers (e.g. `mirage`, `oasis`). Scan configured/global extensions
 * statically for `registerProvider("<provider>", ...)` so only the needed provider extension(s)
 * are passed explicitly via `-e`.
 */
export function resolveProviderExtensionPaths(
	provider: string,
	opts: { agentDir?: string } = {},
): string[] {
	const trimmed = provider.trim();
	if (!trimmed) return [];
	const agentDir = opts.agentDir ?? getAgentDir();
	const extensionsRoot = join(agentDir, "extensions");
	const candidates: string[] = [];
	const seen = new Set<string>();
	const addEntry = (entryPath: string) => {
		const canon = canonicalPath(entryPath);
		if (seen.has(canon)) return;
		seen.add(canon);
		candidates.push(entryPath);
	};

	const settingsPath = join(agentDir, "settings.json");
	if (existsSync(settingsPath)) {
		try {
			const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { extensions?: unknown };
			if (Array.isArray(settings.extensions)) {
				for (const raw of settings.extensions) {
					if (typeof raw !== "string" || !raw.trim()) continue;
					const resolved = resolve(agentDir, raw.trim());
					for (const entry of resolveExtensionEntrypoints(resolved)) addEntry(entry);
				}
			}
		} catch {
			// ignore malformed settings.json
		}
	}

	if (existsSync(extensionsRoot)) {
		try {
			for (const entry of readdirSync(extensionsRoot, { withFileTypes: true })) {
				const fullPath = join(extensionsRoot, entry.name);
				if (entry.isFile() && EXT_FILE_RE.test(entry.name)) {
					addEntry(fullPath);
				} else if (entry.isDirectory()) {
					for (const resolved of resolveExtensionEntrypoints(fullPath)) addEntry(resolved);
				}
			}
		} catch {
			// ignore unreadable extensions dir
		}
	}

	return candidates.filter((entryPath) => extensionRegistersProvider(entryPath, trimmed, extensionsRoot));
}

export function buildWorkerArgv(opts: {
	model: ConfiguredModel;
	sessionName: string;
	kickoffPrompt: string;
	agentExtensionPath?: string;
	providerExtensionPaths?: string[];
}): string[] {
	const pi = resolvePiBinary();
	const agentExt = opts.agentExtensionPath ?? AGENT_EXTENSION_PATH;
	const providerExts = opts.providerExtensionPaths ?? resolveProviderExtensionPaths(opts.model.provider);
	const args = [
		...pi.baseArgs,
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--no-builtin-tools",
		"--model",
		modelArg(opts.model),
	];
	if (opts.model.thinking) args.push("--thinking", opts.model.thinking);
	args.push("-e", agentExt);
	const seenExt = new Set([canonicalPath(agentExt)]);
	for (const extPath of providerExts) {
		const canon = canonicalPath(extPath);
		if (seenExt.has(canon)) continue;
		seenExt.add(canon);
		args.push("-e", extPath);
	}
	args.push("-n", opts.sessionName);
	// Node's spawn() rejects any argv containing NUL (execve cannot carry one). The kickoff
	// prompt embeds raw conversation content verbatim, and that content is untrusted input —
	// PDF-extracted tool output (e.g. knowledge_search snippets) has been observed carrying
	// real "\0" chars. Strip them at this single point every worker argv is built through.
	args.push("-p", opts.kickoffPrompt.replace(/\0/g, ""));
	return [pi.command, ...args];
}

export type WorkerExit = { code: number | null; signal: NodeJS.Signals | null; stderr: string };

/**
 * Spawn a headless worker; resolve when it exits. Workers run in their master session's
 * `.memory/<sessionId>/` root (not the project cwd) so pi keys the run into a distinct global
 * session bucket and it never clutters the project's `/resume` picker. The root is ensured to
 * exist before spawn — `spawn()` would ENOENT otherwise (the memory root is created lazily on
 * first durable write when there is no parent to seed).
 */
export function spawnWorker(opts: {
	argv: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Delay between SIGTERM and SIGKILL escalation (defaults to 3000ms). */
	killGraceMs?: number;
}): Promise<WorkerExit> {
	const [command, ...rawRest] = opts.argv;
	const rest = [...rawRest];
	// Linux enforces MAX_ARG_STRLEN = 131,072 bytes (128 KiB) per single argv element; a 30k+ token
	// chunk (~130-160 KB) passed as `-p <prompt>` in argv fails immediately with `spawn E2BIG`.
	// Extract the `-p` prompt payload and pipe it via stdin (`pi -p` reads piped stdin into the
	// same recorded initial user message via readPipedStdin/buildInitialMessage).
	let stdinPrompt: string | undefined;
	const pIdx = rest.lastIndexOf("-p");
	if (pIdx !== -1 && pIdx + 1 < rest.length) {
		const candidate = rest[pIdx + 1];
		if (
			candidate !== undefined &&
			!candidate.startsWith("@") &&
			(!candidate.startsWith("-") || candidate.startsWith("---"))
		) {
			stdinPrompt = candidate;
			rest.splice(pIdx + 1, 1);
		}
	}
	mkdirSync(opts.cwd, { recursive: true });
	return new Promise<WorkerExit>((resolvePromise) => {
		const proc = spawn(command, rest, {
			cwd: opts.cwd,
			env: opts.env,
			stdio: [stdinPrompt !== undefined ? "pipe" : "ignore", "ignore", "pipe"],
		});
		if (stdinPrompt !== undefined && proc.stdin) {
			proc.stdin.on("error", () => {
				// Ignore EPIPE if the child exits before draining stdin.
			});
			proc.stdin.end(stdinPrompt, "utf8");
		}
		let stderr = "";
		let timedOut = false;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let settled = false;

		const kill = () => {
			try {
				proc.kill("SIGTERM");
			} catch {
				// Process may already have exited.
			}
			if (killTimer === undefined) {
				killTimer = setTimeout(() => {
					if (!settled && proc.exitCode === null && proc.signalCode === null) {
						try {
							proc.kill("SIGKILL");
						} catch {
							// Process may already have exited.
						}
					}
				}, opts.killGraceMs ?? 3000);
				killTimer.unref?.();
			}
		};

		const cleanup = () => {
			if (timeoutTimer !== undefined) {
				clearTimeout(timeoutTimer);
				timeoutTimer = undefined;
			}
			if (killTimer !== undefined) {
				clearTimeout(killTimer);
				killTimer = undefined;
			}
			if (opts.signal) {
				opts.signal.removeEventListener("abort", kill);
			}
		};

		const finish = (code: number | null, signal: NodeJS.Signals | null, errText?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			let outStderr = stderr || errText || "";
			let outCode = code;
			if (timedOut) {
				const msg = `worker timed out after ${opts.timeoutMs}ms`;
				outStderr = outStderr ? `${outStderr.trimEnd()}\n${msg}` : msg;
				if (outCode === null || outCode === 0) outCode = 1;
			}
			resolvePromise({ code: outCode, signal, stderr: outStderr });
		};

		proc.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		proc.on("error", (err: Error) => finish(1, null, err.message || "spawn error"));
		proc.on("close", (code, signal) => finish(code, signal));

		if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
			timeoutTimer = setTimeout(() => {
				timedOut = true;
				kill();
			}, opts.timeoutMs);
			timeoutTimer.unref?.();
		}

		if (opts.signal) {
			if (opts.signal.aborted) kill();
			else opts.signal.addEventListener("abort", kill, { once: true });
		}
	});
}

export type WorkerLaunchEnv = {
	/**
	 * Absolute root the worker's sandbox resolves against (`OM_MEMORY_DIR`) and the cwd it runs in.
	 * Normally the live `.memory/<sessionId>/`; during a STAGED consolidation (S3) it is the work
	 * generation, so the run's writes land outside the live memory until they are promoted.
	 */
	sandboxRoot: string;
	/**
	 * Root that owns the transient `.runs/` IPC (result + cost files). Defaults to `sandboxRoot`;
	 * a staged run keeps it on the LIVE root so the orchestrator reads a worker's cost/result
	 * through the same path it always has — the work generation is deliberately not trusted for
	 * IPC (it is discarded on failure).
	 */
	ipcRoot?: string;
	runId: string;
};

/**
 * Build the env a worker subprocess needs to write its result file. The chunk itself is NOT
 * passed via env/file — it is the `pi -p` prompt (recorded user message) so the run stays
 * faithfully inspectable on resume.
 */
export function buildWorkerEnv(role: "observer" | "consolidator", opts: WorkerLaunchEnv): NodeJS.ProcessEnv {
	const ipcRoot = opts.ipcRoot ?? opts.sandboxRoot;
	return {
		...process.env,
		OM_WORKER: role,
		OM_RUN_ID: opts.runId,
		OM_RESULT_PATH: runResultPath(ipcRoot, opts.runId),
		// Per-run cost handoff: the worker extension writes pi's built-in usage.cost.total here.
		OM_COST_PATH: runCostPath(ipcRoot, opts.runId),
		// Sandbox root for the consolidator's scoped file tools (design risk 6).
		OM_MEMORY_DIR: opts.sandboxRoot,
	};
}
