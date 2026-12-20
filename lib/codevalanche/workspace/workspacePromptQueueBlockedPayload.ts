import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../agent/codevalancheAgentRunSelection.ts"
import { readCodevalancheRunModelChoice } from "../../ai/codevalancheAgentDefaultChoice.ts"
import { isCodevalancheLegacyDefaultQueuePayload } from "../../ai/codevalancheHarnessDefaultModel.ts"

type QueuePayloadShape = { modelId?: unknown; modelChoice?: unknown }

/** An exact queued row names its model; a native-default choice never does. */
export function isWorkspacePromptQueueExactPayload(payload: QueuePayloadShape): boolean {
  return !isCodevalancheAgentDefaultRunChoice(payload.modelChoice) && typeof payload.modelId === "string"
}

/**
 * THE single "this queued row is blocked and must be skipped" predicate. The
 * client drain, the client projection, the route pre-check, the intent reducer
 * and the desktop dispatcher all ask this, so a blocked row (kept visible, with
 * Remove) never makes one side claim a row the other side refuses.
 */
export function isWorkspacePromptQueuePayloadBlocked(payload: QueuePayloadShape): boolean {
  if ("selectionState" in payload || "unresolvedSelection" in payload || "unresolvedSelectionOwnKeys" in payload) return true
  try { if (readCodevalancheAgentDefaultRunSelection(payload)) return false } catch { return true }
  if (!isWorkspacePromptQueueExactPayload(payload) || isCodevalancheLegacyDefaultQueuePayload(payload as { modelId?: string; modelChoice?: unknown })) return true
  if (!payload.modelChoice) return false
  const selection = readCodevalancheRunModelChoice(payload.modelChoice)
  return selection.kind !== "resolved" || isCodevalancheAgentDefaultRunChoice(selection.choice)
}
