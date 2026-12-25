import type { CodevalancheNativePermission } from "../../../../lib/ai/codevalancheNativePermission.ts"
import { isDraftWorkspaceConversationId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { isCodevalancheStudioUnrestrictedPermissionMode } from "../codevalancheStudioPermissionModes.ts"

/**
 * N4 / B19: the permission modes picked in this session, per harness, with the
 * conversation each pick was made in. The composer container lives per
 * project, so this state outlives the conversation a pick was made in.
 */
export type AgentChatNativePermissionSessionSelections = {
  modelAuthorityIdentity: string
  permissions: Record<string, CodevalancheNativePermission>
  conversationIds: Record<string, string>
  /** The last pick made in each saved conversation, or the one it was started with as a New task. */
  conversationPicks?: Record<string, Record<string, CodevalancheNativePermission>>
}

/** Records a pick made in `conversationId`: the session's latest, and that conversation's own. */
export function recordAgentChatNativePermissionPick(
  current: AgentChatNativePermissionSessionSelections,
  modelAuthorityIdentity: string,
  conversationId: string,
  permission: CodevalancheNativePermission,
): AgentChatNativePermissionSessionSelections {
  const kept = current.modelAuthorityIdentity === modelAuthorityIdentity ? current : null
  return {
    modelAuthorityIdentity,
    permissions: { ...kept?.permissions, [permission.contractId]: permission },
    conversationIds: { ...kept?.conversationIds, [permission.contractId]: conversationId },
    // Every New task has the same id, so none has a pick of its own to come back to.
    conversationPicks: isDraftWorkspaceConversationId(conversationId) ? { ...kept?.conversationPicks }
      : { ...kept?.conversationPicks, [conversationId]: { ...kept?.conversationPicks?.[conversationId], [permission.contractId]: permission } },
  }
}

/**
 * A New task that becomes conversation `to` keeps the picks made on it. Both
 * the direct Send and the queued New task (the server tick turns the draft
 * queue into a conversation) go through here before navigating.
 */
export function adoptAgentChatNativePermissionSessionSelections<T extends AgentChatNativePermissionSessionSelections>(
  current: T,
  fromConversationId: string,
  toConversationId: string,
): T {
  if (!fromConversationId.trim() || !toConversationId.trim() || fromConversationId === toConversationId) return current
  const conversationIds = { ...current.conversationIds }
  const picks = { ...current.conversationPicks?.[toConversationId] }
  let changed = false
  for (const [harnessId, permission] of Object.entries(current.permissions)) {
    const pickedHere = conversationIds[harnessId] === fromConversationId
    // The New task was shown the latest restricted pick too, wherever it was made: it is now this conversation's.
    if (!pickedHere && (!isDraftWorkspaceConversationId(fromConversationId)
      || isCodevalancheStudioUnrestrictedPermissionMode({ harnessId, modeId: permission.value }))) continue
    if (pickedHere) conversationIds[harnessId] = toConversationId
    picks[harnessId] = permission
    changed = true
  }
  return changed ? { ...current, conversationIds, conversationPicks: { ...current.conversationPicks, [toConversationId]: picks } } : current
}

/**
 * The New task id (`draft-new`) is reused by every New task of the project.
 * When the view leaves it for anything else, an unrestricted pick still bound
 * to it (never sent, or sent through a path that did not adopt it) is dropped,
 * so the next New task starts on the safe harness default. A pick already
 * adopted by the conversation the draft became is bound to that conversation
 * and is untouched; safe picks keep following the person, as before.
 */
export function releaseAgentChatNativePermissionDraftSelections<T extends AgentChatNativePermissionSessionSelections>(
  current: T,
  leftConversationId: string,
  enteredConversationId: string,
): T {
  if (!isDraftWorkspaceConversationId(leftConversationId) || leftConversationId === enteredConversationId) return current
  const permissions = { ...current.permissions }
  const conversationIds = { ...current.conversationIds }
  let changed = false
  for (const [harnessId, selectedIn] of Object.entries(current.conversationIds)) {
    if (selectedIn !== leftConversationId) continue
    const permission = permissions[harnessId]
    if (!permission || !isCodevalancheStudioUnrestrictedPermissionMode({ harnessId, modeId: permission.value })) continue
    delete permissions[harnessId]
    delete conversationIds[harnessId]
    changed = true
  }
  return changed ? { ...current, permissions, conversationIds } : current
}
