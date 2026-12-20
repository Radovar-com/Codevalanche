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
  let changed = false
  for (const [harnessId, selectedIn] of Object.entries(conversationIds)) {
    if (selectedIn !== fromConversationId) continue
    conversationIds[harnessId] = toConversationId
    changed = true
  }
  return changed ? { ...current, conversationIds } : current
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
