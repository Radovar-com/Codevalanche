/**
 * Astra's audit 6, point 6 (23 Dec 2026): the profile grouped answers by the
 * project's name. The engine's own rule is proven in `usage_profile.rs`; this
 * is the same rule in the Studio's copy.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheProfileApiPayload } from "../../lib/ai-usage/codevalancheProfileApi.ts"
import { AiUsageEventSchema, type AiUsageEvent } from "../../lib/ai-usage/schemas.ts"

const subject = { tenantId: "tenant", userId: "user" }

async function mostWorked(history: ReadonlyArray<readonly [workspaceId: string | null, name: string, prompts: number]>) {
  const events: AiUsageEvent[] = []
  for (const [workspaceId, name, prompts] of history) {
    for (let index = 0; index < prompts; index += 1) {
      const id = `aiu_native_${String(events.length + 1).padStart(32, "0")}`
      const runId = `run_${events.length + 1}`
      events.push(AiUsageEventSchema.parse({
        schemaVersion: 2, id, idempotencyKey: id, eventType: "usage", createdAt: `2026-09-10T09:0${events.length}:00.000Z`, ...subject,
        surface: "codevalanche_external_agent", provider: "codex", modelId: "gpt-5", providerRequestId: null, usageStatus: "complete",
        usageSource: "worker_reported", billableStatus: "unknown", tokenCompleteness: "complete", inputTokens: 70, outputTokens: 30,
        totalTokens: 100, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, imageUnits: 0, documentPages: 0,
        context: { ...(workspaceId ? { workspaceId } : {}), runId, turnId: runId, invocationIndex: 0, projectNameSnapshot: name },
        metadata: { recorderVersion: "codevalanche-native-usage/v1", requestIdAnchor: `worker:codex:${runId}`, identitySource: "session_context" },
      }))
    }
  }
  const store = { query: async () => ({ events, hasMore: false }) } as never
  return (await buildCodevalancheProfileApiPayload({ subject, store, today: "2026-09-10", timeZone: "UTC" })).insights.mostWorkedProject
}

test("a renamed project keeps its earlier work, under its last name", async () => {
  assert.deepEqual(await mostWorked([["a", "Demo", 2], ["a", "Nova", 2], ["c", "Core", 3]]), { title: "Nova", promptCount: 4 })
})

test("two projects that had the same name are two projects", async () => {
  assert.deepEqual(await mostWorked([["a", "Demo", 2], ["b", "Demo", 2], ["c", "Core", 3]]), { title: "Core", promptCount: 3 })
})

test("history without a project id is not added to a project of that name", async () => {
  assert.deepEqual(await mostWorked([[null, "Demo", 2], ["a", "Demo", 2], ["c", "Core", 3]]), { title: "Core", promptCount: 3 })
  assert.deepEqual(await mostWorked([[null, "Demo", 4], ["a", "Demo", 3]]), { title: "Demo", promptCount: 4 })
})
