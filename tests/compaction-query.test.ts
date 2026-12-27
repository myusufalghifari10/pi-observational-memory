import { describe, expect, it } from "vitest";

import { buildCompactionQuery, QUERY_MAX_CHARS } from "../src/hooks/compaction-hook.js";
import type { Entry, StateDoc } from "../src/ledger/index.js";
import { rawMessage } from "./fixtures/session.js";

function customMessage(id: string, customType: string, content: string): Entry {
	return {
		type: "custom_message",
		id,
		timestamp: "2026-05-02T10:00:00.000Z",
		customType,
		content,
	};
}

describe("P1.3 segment-budgeted buildCompactionQuery", () => {
	it("retains customInstructions, ## Next, and ## Open loops even when the user prompt exceeds 2000 chars", () => {
		const longPrompt = `PROMPT_START ${"x".repeat(2500)} PROMPT_END`;
		const branch: Entry[] = [rawMessage("u1", longPrompt)];
		const state: StateDoc = {
			body: [
				"## Goal",
				"Keep memory fast",
				"## Next",
				"NEXT_MARKER finish auth refactor",
				"## Open loops",
				"LOOP_MARKER verify refresh token expiry",
			].join("\n"),
		};

		const query = buildCompactionQuery(branch, state, "FOCUS_MARKER auth middleware");
		expect(query).toBeDefined();
		expect(query!.length).toBeLessThanOrEqual(QUERY_MAX_CHARS);
		expect(query).toContain("FOCUS_MARKER auth middleware");
		expect(query).toContain("PROMPT_START");
		expect(query).not.toContain("PROMPT_END");
		expect(query).toContain("NEXT_MARKER finish auth refactor");
		expect(query).toContain("LOOP_MARKER verify refresh token expiry");
	});

	it("gives recentMessages[0] 900 chars without customInstructions and 800 chars with it", () => {
		const branch: Entry[] = [rawMessage("u1", "a".repeat(1200))];
		const withoutCustom = buildCompactionQuery(branch, undefined);
		expect(withoutCustom?.length).toBe(900);

		const withCustom = buildCompactionQuery(branch, undefined, "c".repeat(400));
		expect(withCustom).toBeDefined();
		const lines = withCustom!.split("\n");
		expect(lines[0].length).toBe(300);
		expect(lines[1].length).toBe(800);
	});

	it("fills remaining budget with older user messages while skipping om.* custom messages", () => {
		const branch: Entry[] = [
			rawMessage("u1", `OLDEST_${"o".repeat(1500)}`),
			rawMessage("u2", `PREV_${"p".repeat(100)}`),
			customMessage("cm-skip", "om.resume", "SHOULD_NOT_APPEAR"),
			rawMessage("u3", "LATEST_MSG"),
		];
		const query = buildCompactionQuery(branch, undefined, "FOCUS");
		expect(query).toBeDefined();
		expect(query!.length).toBeLessThanOrEqual(QUERY_MAX_CHARS);
		expect(query).toContain("FOCUS");
		expect(query).toContain("LATEST_MSG");
		expect(query).toContain("PREV_");
		expect(query).toContain("OLDEST_");
		expect(query).not.toContain("SHOULD_NOT_APPEAR");
	});

	it("returns undefined when no user messages, state sections, or customInstructions exist", () => {
		const branch: Entry[] = [customMessage("cm-1", "om.bridge", "internal")];
		expect(buildCompactionQuery(branch, undefined, "   ")).toBeUndefined();
	});
});
