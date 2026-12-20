import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { translateCodevalancheSettings } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"

/** Presentation carries intent; an observed model must never rewrite a submitted default. */
export function agentChatRunEntrySelection(draft: StudioChatRunPromptDraft, exactModelId?: string) {
  return isCodevalancheAgentDefaultRunChoice(draft.modelChoice)
    ? { modelChoice: structuredClone(draft.modelChoice) }
    : { modelId: exactModelId ?? draft.modelId! }
}

export function agentChatRunSelectionTitle(draft: StudioChatRunPromptDraft): string {
  return isCodevalancheAgentDefaultRunChoice(draft.modelChoice)
    ? translateCodevalancheSettings("settings.aiConnections.automatic") : draft.modelId!
}
