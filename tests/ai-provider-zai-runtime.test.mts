import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_DESKTOP_ZAI_MODELS } from "../lib/desktop/codevalancheDesktopModelPickerBridge.ts"
import { CODEVALANCHE_ZAI_MODEL_CAPABILITIES } from "../lib/ai/providers/zaiModelReasoningContract.ts"
import {
  getChatModelAvailableIntelligence,
  getChatModelIntelligenceLabel,
  getChatModelReasoningControlLabel,
} from "../app/studio/_components/codevalancheChatModelPolicy.ts"

test("Z.ai reasoning policy exposes the exact model-aware label matrix", () => {
  assert.deepEqual(
    CODEVALANCHE_DESKTOP_ZAI_MODELS.map(({ id, label }) => ({ id, label })),
    [
      { id: "zai:glm-5.2", label: "GLM-5.2" },
      { id: "zai:glm-5-turbo", label: "GLM-5-Turbo" },
    ],
  )
  // The levels and their names are ZCode's, so they belong to the route ZCode
  // runs (Coding Plan); the `zai` API-key route is Claude Code's gateway, where
  // Claude Code declares none (tests/codevalanche-reasoning-harness-vocabulary.test.mts).
  for (const glm of [{ id: "zai:glm-5.2" }, { id: "zai:glm-5.2", harnessId: "claude-code" }]) {
    assert.deepEqual(getChatModelAvailableIntelligence(glm), [])
  }
  for (const prefix of ["zai-plan"] as const) {
    const glm = { id: `${prefix}:glm-5.2` }
    assert.deepEqual(getChatModelAvailableIntelligence(glm), ["low", "high", "extra_high"])
    assert.deepEqual(
      getChatModelAvailableIntelligence(glm).map((level) => getChatModelIntelligenceLabel(glm, level)),
      ["No thinking", "High", "Max"],
    )
    const turbo = { id: `${prefix}:glm-5-turbo` }
    assert.deepEqual(getChatModelAvailableIntelligence(turbo), ["low", "high"])
    assert.deepEqual(
      getChatModelAvailableIntelligence(turbo).map((level) => getChatModelIntelligenceLabel(turbo, level)),
      ["Off", "On"],
    )
    assert.equal(getChatModelReasoningControlLabel(turbo), "Reasoning")
  }
})

test("GLM-5-Turbo publishes the exact provider maximum in provider and routing contracts", () => {
  assert.equal(
    CODEVALANCHE_ZAI_MODEL_CAPABILITIES.find(({ modelId }) => modelId === "glm-5-turbo")?.maxOutputTokens,
    131_072,
  )
})
