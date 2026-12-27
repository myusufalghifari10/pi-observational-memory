import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface ConfiguredModel {
	provider: string;
	id: string;
	thinking?: ModelThinkingLevel;
}

export interface Config {
	/** Raw-history token size of one observation chunk (fixed boundary). */
	chunkTokens: number;
	/** Overlap between adjacent chunks; default 0 in v1. */
	chunkOverlapTokens: number;
	/** Target size of the active observation pool; the buffer drains back toward this after consolidation. */
	poolTargetTokens: number;
	/** Active-pool token count that triggers a consolidation (200% of target). */
	consolidateAtPoolTokens: number;
	/** Live context-window usage that triggers compaction. */
	compactAtContextTokens: number;
	/** Verbatim raw tail kept after the cutoff; snaps to a chunk boundary. */
	tailTokens: number;
	/**
	 * Target size of `.memory/JOURNEY.md`, the running descriptive project history the
	 * consolidator appends to and pushes into every compaction block. When the file grows past
	 * this, the consolidator compresses its oldest entries (recent history stays detailed).
	 */
	journeyTargetTokens: number;
	/** [5]+[6] shared render token budget passed to renderSummaryV2. */
	renderBudgetTokens: number;
	/** [5] max rendered RELEVANT MEMORY lines passed to renderSummaryV2. */
	relevantTopK: number;
	/** Max simultaneous in-flight observer subprocesses. */
	observerConcurrency: number;
	/**
	 * Queue workers one at a time: never more than ONE worker subprocess (observer OR
	 * consolidator) in flight. The pipeline is ALWAYS sequential — this flag is forced true on
	 * every config load (a legacy `false` in settings.json is ignored) and survives only so the
	 * runtime slot math reads a single switch. The queue is event-driven; when the pool is due
	 * for consolidation the consolidator gets the slot before new observers.
	 */
	serialWorkers: boolean;
	models: {
		observer: ConfiguredModel;
		consolidator: ConfiguredModel;
	};
	/**
	 * Resume the agent automatically after a compaction that fired mid-run (a `turn_end` with
	 * pending tool work). A `turn_end` that is also the run's terminal turn never auto-resumes —
	 * it stops as if nothing happened. Default true.
	 */
	resumeAfterMidRunCompaction: boolean;
	/** Power-user setting: disable all triggers (distinct from the on/off gate). */
	passive: boolean;
	/** Emit the NDJSON debug log. */
	debugLog: boolean;
	/** Watchdog timeout in ms for worker subprocesses (0 disables timeout). */
	workerTimeoutMs: number;
}

export const DEFAULTS: Config = {
	chunkTokens: 10_000,
	chunkOverlapTokens: 0,
	poolTargetTokens: 10_000,
	consolidateAtPoolTokens: 15_000,
	compactAtContextTokens: 64_000,
	tailTokens: 20_000,
	journeyTargetTokens: 1_000,
	renderBudgetTokens: 18_000,
	relevantTopK: 5,
	observerConcurrency: 4,
	serialWorkers: true,
	resumeAfterMidRunCompaction: true,
	models: {
		observer: { provider: "openrouter", id: "z-ai/glm-5.3", thinking: "low" },
		consolidator: { provider: "openrouter", id: "z-ai/glm-5.3", thinking: "medium" },
	},
	passive: false,
	debugLog: false,
	workerTimeoutMs: 240_000,
};

const THINKING_LEVEL_VALUES: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const SETTINGS_KEY = "observational-memory";
const PASSIVE_ENV = "PI_OM_PASSIVE";

function positiveIntegerOrUndefined(value: unknown): number | undefined {
	return Number.isInteger(value) && typeof value === "number" && value > 0 ? value : undefined;
}

function isThinkingLevel(value: unknown): value is ModelThinkingLevel {
	return typeof value === "string" && (THINKING_LEVEL_VALUES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeModel(value: unknown, fallback: ConfiguredModel): ConfiguredModel {
	if (!isRecord(value)) return fallback;
	const provider = nonEmptyString(value.provider) ?? fallback.provider;
	const id = nonEmptyString(value.id) ?? fallback.id;
	const model: ConfiguredModel = { provider, id };
	const thinking = isThinkingLevel(value.thinking) ? value.thinking : fallback.thinking;
	if (thinking) model.thinking = thinking;
	return model;
}

export function normalizeSettingsConfig(value: Record<string, unknown>, base: Config): Partial<Config> {
	const normalized: Partial<Config> = {};
	const numberKeys = [
		"chunkTokens",
		"chunkOverlapTokens",
		"poolTargetTokens",
		"consolidateAtPoolTokens",
		"compactAtContextTokens",
		"tailTokens",
		"journeyTargetTokens",
		"renderBudgetTokens",
		"relevantTopK",
		"observerConcurrency",
		"workerTimeoutMs",
	] as const;
	for (const key of numberKeys) {
		const normalizedValue = positiveIntegerOrUndefined(value[key]);
		if (normalizedValue !== undefined) normalized[key] = normalizedValue;
	}
	// chunkOverlapTokens and workerTimeoutMs may legitimately be 0.
	if (value.chunkOverlapTokens === 0) normalized.chunkOverlapTokens = 0;
	if (value.workerTimeoutMs === 0) normalized.workerTimeoutMs = 0;
	if (typeof value.resumeAfterMidRunCompaction === "boolean")
		normalized.resumeAfterMidRunCompaction = value.resumeAfterMidRunCompaction;
	// The pipeline is ALWAYS sequential: a boolean legacy value is accepted as valid input but
	// ALWAYS normalizes to true, so `serialWorkers: false` in settings.json can never re-enable
	// parallel observers. Non-boolean garbage is still ignored (undefined ⇒ DEFAULTS).
	if (typeof value.serialWorkers === "boolean") normalized.serialWorkers = true;
	if (typeof value.passive === "boolean") normalized.passive = value.passive;
	if (typeof value.debugLog === "boolean") normalized.debugLog = value.debugLog;
	if (isRecord(value.models)) {
		normalized.models = {
			observer: normalizeModel(value.models.observer, base.models.observer),
			consolidator: normalizeModel(value.models.consolidator, base.models.consolidator),
		};
	}
	return normalized;
}

export function readEnvConfig(env: NodeJS.ProcessEnv = process.env): Partial<Config> {
	const rawPassive = env[PASSIVE_ENV];
	if (rawPassive === undefined) return {};
	const passive = rawPassive.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(passive)) return { passive: true };
	if (["0", "false", "no", "off"].includes(passive)) return { passive: false };
	return {};
}

/**
 * Merge the two settings files layer-by-layer: the global file is normalized against DEFAULTS
 * first, then the project file is normalized against THAT result — so a field the project file
 * does not mention falls back to the global file's value (and to DEFAULTS only when the global
 * file also does not mention it). Fixes the old bug where a project file setting only
 * `models.observer.thinking` silently reset provider/id to DEFAULTS instead of the global file's.
 */
export function mergeSettingsConfig(globalRaw: unknown, projectRaw: unknown): Partial<Config> {
	const globalNormalized = normalizeSettingsConfig(isRecord(globalRaw) ? globalRaw : {}, DEFAULTS);
	const globalBase: Config = {
		...DEFAULTS,
		...globalNormalized,
		models: { ...DEFAULTS.models, ...(globalNormalized.models ?? {}) },
	};
	const projectNormalized = normalizeSettingsConfig(isRecord(projectRaw) ? projectRaw : {}, globalBase);
	return {
		...globalBase,
		...projectNormalized,
		models: { ...globalBase.models, ...(projectNormalized.models ?? {}) },
	};
}

function readNamespacedRaw(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
		const nested = raw[SETTINGS_KEY];
		return isRecord(nested) ? nested : {};
	} catch {
		return {};
	}
}

export function loadConfig(cwd: string, env: NodeJS.ProcessEnv = process.env): Config {
	const globalPath = join(getAgentDir(), "settings.json");
	const projectPath = join(cwd, ".pi", "settings.json");
	const merged = mergeSettingsConfig(readNamespacedRaw(globalPath), readNamespacedRaw(projectPath));
	const envConfig = readEnvConfig(env);
	return {
		...DEFAULTS,
		...merged,
		...envConfig,
		models: { ...DEFAULTS.models, ...(merged.models ?? {}) },
	};
}
