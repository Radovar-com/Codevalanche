import { assertCodevalancheLegacyModelWrite, CodevalancheModelPreferenceWriteError, readCodevalancheModelPreferenceLegacyModelId, serializeCodevalancheModelPreference, type CodevalancheModelPreference } from "../../ai/codevalancheModelPreference.ts"
import type { CodevalancheWorkspaceConversationSummary } from "./workspaceConversationTypes.ts"
import { readWorkspaceAgentLoopHistory } from "./workspaceAgentLoopHistory.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../ai/codevalancheHarnessDefaultModel.ts"

export function patchWorkspaceConversationModelPreference(current: Pick<CodevalancheWorkspaceConversationSummary, "modelId" | "modelPreference">, patch: { modelId?: string | null; modelPreference?: CodevalancheModelPreference | null }) {
  assertCodevalancheLegacyModelWrite(patch.modelId, current.modelId)
  if (patch.modelPreference && patch.modelId) throw new CodevalancheModelPreferenceWriteError("conflicting_model_preferences")
  if (patch.modelPreference !== undefined) {
    const modelPreference = patch.modelPreference === null ? null : serializeCodevalancheModelPreference(patch.modelPreference)
    // Rollback dual write: an exact choice also lands in the legacy scalar 1.0.1 reads.
    return { modelId: readCodevalancheModelPreferenceLegacyModelId(modelPreference), modelPreference }
  }
  if (patch.modelId !== undefined) return { modelId: isCodevalancheHarnessDefaultModelId(patch.modelId) ? patch.modelId : patch.modelId?.trim() || null, ...(current.modelPreference !== undefined ? { modelPreference: null } : {}) }
  return {}
}

/** Called inside the conversation ledger mutation, with that ledger's source row. */
export async function readSavedWorkspaceConversationForkPreference(input: {
  workspaceId: string; workspaceRoot: string; source: CodevalancheWorkspaceConversationSummary; conversations: readonly CodevalancheWorkspaceConversationSummary[]; runId?: string | null
}): Promise<Pick<CodevalancheWorkspaceConversationSummary, "modelId" | "reasoningEffort" | "permissionMode" | "modelPreference">> {
  const source = input.source
  // Existing history records saved run intent, not native model observations.
  // An owned anchor precedes the source's subsequently selected preference.
  let run: { modelId?: string | null; reasoningEffort?: string | null } | undefined
  if (input.runId) {
    try {
      const savedOwners = new Set<string>()
      let ancestor: CodevalancheWorkspaceConversationSummary | undefined = source
      while (ancestor && !savedOwners.has(ancestor.id)) {
        savedOwners.add(ancestor.id)
        const parentId: string | null = ancestor.forkedFromConversationId
        ancestor = parentId ? input.conversations.find((candidate) => candidate.id === parentId) : undefined
      }
      const history = await readWorkspaceAgentLoopHistory({ workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot })
      run = history.runs.find((candidate) => candidate.id === input.runId && candidate.conversationId !== undefined && savedOwners.has(candidate.conversationId))
    } catch { /* Missing historical evidence leaves the saved source intent intact. */ }
  }
  if (!run?.modelId && source.modelPreference) return { modelId: readCodevalancheModelPreferenceLegacyModelId(source.modelPreference), modelPreference: source.modelPreference, reasoningEffort: source.reasoningEffort, permissionMode: source.permissionMode }
  return { modelId: run?.modelId || source.modelId || null, reasoningEffort: run?.reasoningEffort || source.reasoningEffort || null, permissionMode: source.permissionMode, ...(source.modelPreference !== undefined ? { modelPreference: null } : {}) }
}
