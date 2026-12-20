import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { CodevalancheAgentDefaultChoice, CodevalancheModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"

export type AgentChatDesktopProtocolRunSelection =
  | { selectedModelId: string; modelChoice?: CodevalancheModelChoice }
  | { selectedModelId?: never; modelChoice: CodevalancheAgentDefaultChoice }

/** Copies submitted intent for canonical draft persistence; never introduces a model-id property on default. */
export function copyAgentChatDraftRunSelection(draft: Pick<StudioChatRunPromptDraft, "modelId" | "modelChoice">) {
  const nativeDefault = readCodevalancheAgentDefaultRunSelection(draft)
  if (nativeDefault) return { modelChoice: nativeDefault }
  if (typeof draft.modelId !== "string" || isCodevalancheAgentDefaultRunChoice(draft.modelChoice)) throw new StudioContainerError("invalid_model_choice")
  return { modelId: draft.modelId, ...(draft.modelChoice ? { modelChoice: structuredClone(draft.modelChoice) } : {}) }
}

/** The immutable submitted default tuple is copied whole, never reconstructed as an exact choice. */
export function buildAgentChatDesktopProtocolRunSelection(draft: StudioChatRunPromptDraft, queued: boolean): AgentChatDesktopProtocolRunSelection {
  const nativeDefault = readCodevalancheAgentDefaultRunSelection(draft)
  if (nativeDefault) return { modelChoice: structuredClone(nativeDefault) }
  const exactChoice = draft.modelChoice
  if (typeof draft.modelId !== "string" || isCodevalancheAgentDefaultRunChoice(exactChoice)) throw new StudioContainerError("invalid_model_choice")
  const nativeSourceBinding = exactChoice && (exactChoice.driverId === "codex" && exactChoice.harnessId === "codex"
    || exactChoice.driverId === "anthropic-cli" && exactChoice.harnessId === "claude-code"
    || exactChoice.driverId === "gemini" && exactChoice.harnessId === "gemini-cli" || exactChoice.driverId === "zai-plan" && exactChoice.harnessId === "zcode")
  return { selectedModelId: draft.modelId, ...(exactChoice ? { modelChoice: {
    connectionId: exactChoice.connectionId, driverId: exactChoice.driverId, modelId: exactChoice.modelId,
    ...(exactChoice.harnessId ? { harnessId: exactChoice.harnessId } : {}),
    ...(exactChoice.harnessConnectionId ? { harnessConnectionId: exactChoice.harnessConnectionId } : {}),
    ...(queued && exactChoice.options !== undefined ? { options: structuredClone(exactChoice.options) }
      : nativeSourceBinding && exactChoice.options && Object.hasOwn(exactChoice.options, "nativeSourceRef")
        ? { options: { nativeSourceRef: structuredClone(exactChoice.options.nativeSourceRef) } } : {}),
  } } : {}) }
}
