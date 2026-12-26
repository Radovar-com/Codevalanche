/**
 * Owner, 26 Dec 2026: the reasoning level must be selectable on Antigravity and
 * every other connected subscription, as the agent itself offers it. The entry
 * is the one the native side makes from Antigravity's own list.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { CodevalancheConfiguredConnectionInventorySchema } = await import("../../lib/ai/codevalancheConfiguredConnections.ts")
const { resolveAgentChatEffortModel } = await import("../../app/studio/_components/containers/agentChatEffortModel.ts")
const { toCodevalancheChatModelPolicyOption, coerceChatModelIntelligence, getChatModelAvailableIntelligence, getChatModelIntelligenceLabel } =
  await import("../../app/studio/_components/codevalancheChatModelPolicy.ts")
const { buildAiConnectionModelsOptions } = await import("../../app/studio/settings/_components/aiConnectionModelsOptionsModel.ts")

const saved = JSON.parse(readFileSync(new URL("../../desktop/native/rust/codevalanche-ai-connections/src/feed/antigravity_entry.test.json", import.meta.url), "utf8"))
const connectionId: string = saved.connectionId
const choose = (modelId: string) => ({ connectionId, driverId: "acp", modelId, harnessId: "acp" })
const entry = { ...saved, modelReferences: saved.modelReferences.map((model: { modelId: string }) => ({ ...model, choice: choose(model.modelId.slice(4)) })) }
const inventory = { entries: [entry] } as any
const shown = (modelId: string) => {
  const policy = toCodevalancheChatModelPolicyOption(resolveAgentChatEffortModel(null, choose(modelId) as any, inventory))
  return { policy, levels: getChatModelAvailableIntelligence(policy), names: getChatModelAvailableIntelligence(policy).map(level => getChatModelIntelligenceLabel(policy, level)) }
}

test("the contract keeps the levels an agent announced", () => {
  const entrySchema = CodevalancheConfiguredConnectionInventorySchema.shape.entries.element
  const parsed = entrySchema.safeParse(entry)
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3)))
})

test("the composer offers each Antigravity model's own levels, under Antigravity's names", () => {
  assert.deepEqual(shown("gemini-4-neon").levels, ["low", "medium", "high", "xhigh"])
  assert.deepEqual(shown("gemini-4-neon").names, ["Low", "Medium", "High", "Extra"])
  assert.deepEqual(shown("claude-opus-5-5").levels, ["low", "medium", "high"])
  assert.equal(coerceChatModelIntelligence(shown("gemini-4-neon").policy, "xhigh"), "xhigh", "the choice is kept and sent")
  assert.notEqual(coerceChatModelIntelligence(shown("claude-opus-5-5").policy, "xhigh"), "xhigh", "a level the model does not have is not")
})

test("a model without levels, Automatic and another account's model offer none", () => {
  assert.deepEqual(shown("gemini-pro-orchestrator-neon").levels, [])
  assert.equal(resolveAgentChatEffortModel(null, { kind: "agent_default", connectionId, driverId: "acp", harnessId: "acp" } as any, inventory), null)
  assert.equal(resolveAgentChatEffortModel(null, { ...choose("gemini-4-neon"), connectionId: "cvconn_other" } as any, inventory), null)
})

test("Settings lists the same levels and names", () => {
  const view = buildAiConnectionModelsOptions({ entry, models: [] })
  const neon = view.models.find(row => row.id === "acp:gemini-4-neon")
  assert.deepEqual(neon?.reasoningEfforts, ["low", "medium", "high", "xhigh"])
  assert.equal(neon?.reasoningEffortLabels?.xhigh, "Extra")
})
