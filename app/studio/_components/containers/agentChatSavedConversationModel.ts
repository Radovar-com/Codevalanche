/**
 * The model a saved conversation chose for itself, as the server keeps it
 * (the conversation PATCH writes `modelPreference`, or the legacy `modelId`,
 * with its reasoning effort).
 *
 * ONE rule for both places that read it: the synchronous restore when a
 * conversation opens, and the late repair when the conversation report arrives
 * after the composer already opened on a filled-in default (1.1.85.2 defect D:
 * after an unclean exit the local cache is empty, the report is still loading,
 * and the composer used to keep the app's default model for good).
 *
 * A stale or malformed saved choice is not a choice: it falls back like none,
 * and so does its legacy `modelId` mirror.
 */
export type AgentChatSavedConversationModel<Choice = unknown> =
  | { kind: "choice"; modelChoice: Choice; reasoningEffort: string | null }
  | { kind: "model"; modelId: string; reasoningEffort: string | null }

export type AgentChatSavedConversationModelSource<Choice = unknown> = {
  modelId?: string | null
  modelPreference?: { modelChoice: Choice; reasoningEffort?: string | null } | null
  reasoningEffort?: string | null
} | null | undefined

export function readAgentChatSavedConversationModel<Choice>(
  conversation: AgentChatSavedConversationModelSource<Choice>,
  isRestorableChoice: (choice: Choice) => boolean,
): AgentChatSavedConversationModel<Choice> | null {
  if (!conversation) return null
  const preference = conversation.modelPreference
  if (preference) {
    return isRestorableChoice(preference.modelChoice)
      ? { kind: "choice", modelChoice: preference.modelChoice, reasoningEffort: preference.reasoningEffort ?? null }
      : null
  }
  const modelId = conversation.modelId?.trim() || ""
  return modelId ? { kind: "model", modelId, reasoningEffort: conversation.reasoningEffort ?? null } : null
}
