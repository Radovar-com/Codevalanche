import { buildStudioChatComposerDraft, buildStudioChatComposerDraftId, patchStudioChatComposerDraft, type StudioChatComposerDraft } from "./studioComposerDraftStorage.ts"
import type { StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage.ts"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
import type { CodevalancheAgentDefaultChoice, CodevalancheModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"

type Selection = { modelId: string; modelChoice?: CodevalancheModelChoice } | { modelChoice: CodevalancheAgentDefaultChoice; modelId?: never }
export type StudioChatComposerRunDraftInputs = Omit<Parameters<typeof buildStudioChatComposerDraft>[0], "modelId" | "modelChoice"> & Selection
export type StudioChatComposerRunDraftPatch = Partial<Omit<StudioChatComposerDraft, "id" | "createdAt" | "modelId" | "modelChoice">> & {
  modelId?: string
  modelChoice?: CodevalancheModelChoice | CodevalancheAgentDefaultChoice
}

export function buildStudioChatComposerRunDraft(input: StudioChatComposerRunDraftInputs): StudioChatComposerRunDraft {
  const modelChoice = readCodevalancheAgentDefaultRunSelection(input)
  if (!modelChoice) return buildStudioChatComposerDraft(input as Parameters<typeof buildStudioChatComposerDraft>[0])
  const now = new Date().toISOString()
  const { modelId: _absentId, modelChoice: _inputChoice, references, ...content } = structuredClone(input)
  return { ...content, modelChoice, id: buildStudioChatComposerDraftId(), createdAt: now, updatedAt: now,
    ...(references?.length ? { references: [...references] } : {}) }
}

/** A selection gesture replaces the whole prior arm; content edits retain its captured identity. */
export function patchStudioChatComposerRunDraft(input: {
  draft: StudioChatComposerRunDraft
  patch: StudioChatComposerRunDraftPatch
  updatedAt?: string
}): StudioChatComposerRunDraft {
  const patchDefault = readCodevalancheAgentDefaultRunSelection(input.patch)
  const selectionChanged = Object.hasOwn(input.patch, "modelId") || Object.hasOwn(input.patch, "modelChoice")
  if (!patchDefault && !isCodevalancheAgentDefaultRunChoice(input.draft.modelChoice)) {
    return patchStudioChatComposerDraft({ draft: input.draft as StudioChatComposerDraft,
      patch: input.patch as Partial<StudioChatComposerDraft>, updatedAt: selectionChanged && input.draft.modelChoice
        ? nextSelectionTimestamp(input.draft.updatedAt, input.updatedAt) : input.updatedAt })
  }
  const { modelId: priorModelId, modelChoice: priorChoice, ...content } = input.draft
  const { modelId, modelChoice, ...patch } = input.patch
  const nextSelection = patchDefault ? { modelChoice: patchDefault }
    : Object.hasOwn(input.patch, "modelId") ? { modelId: modelId!, ...(modelChoice ? { modelChoice } : {}) }
      : { ...(priorModelId !== undefined ? { modelId: priorModelId } : {}), ...(priorChoice ? { modelChoice: priorChoice } : {}) }
  if (Object.hasOwn(input.patch, "modelId") && (typeof modelId !== "string" || !modelId.trim())) throw new StudioContainerError("invalid_model_choice")
  return { ...content, ...patch, ...nextSelection,
    updatedAt: selectionChanged ? nextSelectionTimestamp(input.draft.updatedAt, input.updatedAt) : input.updatedAt ?? new Date().toISOString() } as StudioChatComposerRunDraft
}

function nextSelectionTimestamp(previous: string, requested?: string) {
  return new Date(Math.max(Date.parse(previous) + 1 || 0, Date.parse(requested ?? "") || Date.now())).toISOString()
}
