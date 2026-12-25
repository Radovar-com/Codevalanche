import assert from "node:assert/strict"
import test from "node:test"

import { deriveProviderReportedOccupancyPercent } from "../../app/studio/_components/contextWindowUsage.ts"
import { createLiveCodevalancheAgentContextOccupancyReader } from "../../lib/agent/codevalancheAgentContextOccupancy.ts"
import { readContextWindow } from "../../lib/desktop/codexCliRunNotificationProjection.ts"

// Codex counts cached tokens inside the input and reasoning inside the output.
// The Rust readers have the same rows: codevalanche-codex-adapter/src/projection.rs
// and codevalanche-missions/src/context_use.rs.
const rows: readonly [string, Record<string, unknown>, number | null][] = [
  ["its own total", { inputTokens: 100, cachedInputTokens: 80, outputTokens: 20, reasoningOutputTokens: 10, totalTokens: 120 }, 60],
  ["no total", { inputTokens: 100, cachedInputTokens: 80, outputTokens: 20, reasoningOutputTokens: 10 }, 60],
  ["no total, the other spelling", { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, reasoning_output_tokens: 10 }, 60],
  ["no total and no output", { inputTokens: 100, cachedInputTokens: 80 }, null],
  ["no total and no input", { cachedInputTokens: 80, outputTokens: 20 }, null],
]

for (const [name, last, percent] of rows) {
  test(`Codex's context with ${name} reads ${percent ?? "as unknown"}`, () => {
    const type = "thread/tokenUsage/updated"
    const tokenUsage = { last, modelContextWindow: 200 }
    const content = JSON.stringify({ schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType: type,
      raw: { type, threadId: "thread", turnId: "turn", tokenUsage } })
    const read = createLiveCodevalancheAgentContextOccupancyReader({ selectedModelId: "codex:gpt-5", connectionId: "a".repeat(32) })
    const report = read({ kind: "evidence.added", payload: { stdoutLine: true, content } } as unknown as Parameters<typeof read>[0])
    assert.equal(report && deriveProviderReportedOccupancyPercent({ ...report, kind: "retained_context" } as Parameters<typeof deriveProviderReportedOccupancyPercent>[0]), percent)
    const window = readContextWindow({ tokenUsage, selectedModelId: "codex:gpt-5", connectionId: "c", threadId: "thread", turnId: "turn" })
    assert.equal(window?.activeContextTokens ?? null, percent === null ? null : 120)
  })
}
