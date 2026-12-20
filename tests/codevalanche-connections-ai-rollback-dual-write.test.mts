import "./_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { z } from "zod"

import { patchWorkspaceConversationModelPreference } from "../lib/codevalanche/workspace/workspaceConversationModelPreferences.ts"
import { getStudioAppUiStatePath, writeStudioAppUiState } from "../lib/codevalanche/studio/studioUiStateStore.ts"
import { mergeCodevalancheDesktopDefaultModelPreference, mergeCodevalancheDesktopPinnedModelPreference } from "../lib/desktop/codevalancheDesktopSettingsModelPreferences.ts"
import { registerRepositoryImportResolution, withEnv } from "./_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// Shipped 1.0.1 (af922978a) zod shapes, copied verbatim for the model fields and
// parsed NON-strict exactly like 1.0.1: unknown keys (modelPreference,
// lastModelChoicePreference) are silently dropped.
//   lib/codevalanche/workspace/workspaceConversations.ts CodevalancheWorkspaceConversationSummarySchema
//   lib/codevalanche/workspace/schemas/reasoning-effort.ts CodevalancheWorkspaceAgentReasoningEffortSchema
const BaseReasoningEffortSchema = z.string().min(1).max(64)
const BaseConversationModelShape = z.object({
  id: z.string().min(1).max(96),
  modelId: z.string().min(1).nullable().default(null),
  reasoningEffort: BaseReasoningEffortSchema.nullable().default(null),
  permissionMode: z.string().min(1).max(256).nullable().default(null),
})
//   lib/codevalanche/studio/studioUiStateDocument.ts StudioUiModelPreferenceSchema / StudioAppUiStateDocumentSchema
const BaseStudioUiModelPreferenceSchema = z.object({
  modelId: z.string().trim().min(1).max(200),
  reasoningEffort: z.string().trim().min(1).max(64).nullable().default(null),
})
const BaseAppUiModelShape = z.object({
  tenantId: z.string().trim().min(1),
  userId: z.string().trim().min(1),
  lastModelPreference: BaseStudioUiModelPreferenceSchema.nullable().default(null),
})

const exact = { modelChoice: { connectionId: "a".repeat(32), driverId: "codex", harnessId: "codex", modelId: "gpt-5.6" }, reasoningEffort: "high" } as const
const automatic = { modelChoice: { kind: "agent_default", connectionId: "a".repeat(32), driverId: "codex", harnessId: "codex" }, reasoningEffort: null } as const

test("rollback: an exact conversation pick also persists the legacy modelId that 1.0.1 reads", () => {
  const row = { id: "conversation", modelId: null, reasoningEffort: "high", permissionMode: null }
  const persisted = JSON.parse(JSON.stringify({ ...row, ...patchWorkspaceConversationModelPreference(row, { modelPreference: exact as never }) }))
  assert.equal(persisted.modelId, "codex:gpt-5.6", "dual write: legacy field carries the exact model")
  assert.deepEqual(persisted.modelPreference.modelChoice, exact.modelChoice)
  const rolledBack = BaseConversationModelShape.parse(persisted)
  assert.equal(rolledBack.modelId, "codex:gpt-5.6")
  assert.equal("modelPreference" in rolledBack, false, "1.0.1 drops the canonical field")
  // agent_default names no exact model: only it writes null.
  assert.equal(patchWorkspaceConversationModelPreference(row, { modelPreference: automatic as never }).modelId, null)
  assert.equal(patchWorkspaceConversationModelPreference(row, { modelPreference: null }).modelId, null)
})

test("rollback: the canonical app choice mirrors into lastModelPreference and a 1.0.1 parse recovers it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-rollback-dual-write-"))
  try {
    await withEnv({ CODEVALANCHE_WORKSPACE_ROOT: root }, async () => {
      const subject = { tenantId: "local-dev", userId: "local-user" }
      await writeStudioAppUiState({ subject, patch: { lastModelChoicePreference: exact as never } })
      const persisted = JSON.parse(await fs.readFile(getStudioAppUiStatePath(subject.tenantId), "utf8"))
      assert.deepEqual(persisted.lastModelPreference, { modelId: "codex:gpt-5.6", reasoningEffort: "high" })
      assert.deepEqual(BaseAppUiModelShape.parse(persisted).lastModelPreference, { modelId: "codex:gpt-5.6", reasoningEffort: "high" })
      await writeStudioAppUiState({ subject, patch: { lastModelChoicePreference: automatic as never } })
      assert.equal(JSON.parse(await fs.readFile(getStudioAppUiStatePath(subject.tenantId), "utf8")).lastModelPreference, null)
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("rollback: settings default and provider pin mirror an exact canonical choice into the legacy scalar", () => {
  const current = { defaultModelId: null, defaultModelPreference: null, providers: [] } as never
  const merged = mergeCodevalancheDesktopDefaultModelPreference(current, { defaultModelId: null, defaultModelPreference: exact } as never)
  assert.equal(JSON.parse(JSON.stringify(merged)).defaultModelId, "codex:gpt-5.6")
  // A later whole-document save that echoes the pre-mirror null keeps the choice.
  const echoed = mergeCodevalancheDesktopDefaultModelPreference({ defaultModelId: "codex:gpt-5.6", defaultModelPreference: exact } as never, { defaultModelId: null, defaultModelPreference: exact } as never)
  assert.deepEqual(echoed, { defaultModelId: "codex:gpt-5.6", defaultModelPreference: exact })
  // A client that mirrors itself is not a conflict.
  assert.equal(mergeCodevalancheDesktopDefaultModelPreference(current, { defaultModelId: "codex:gpt-5.6", defaultModelPreference: exact } as never).defaultModelId, "codex:gpt-5.6")
  assert.equal(mergeCodevalancheDesktopDefaultModelPreference(current, { defaultModelId: null, defaultModelPreference: automatic } as never).defaultModelId, null)
  assert.equal(mergeCodevalancheDesktopPinnedModelPreference(undefined, { providerId: "codex", pinnedModelPreference: exact } as never).pinnedModelId, "codex:gpt-5.6")
})
