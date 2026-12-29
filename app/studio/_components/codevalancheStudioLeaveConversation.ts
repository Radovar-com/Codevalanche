import { closeCodevalancheStudioHomeBoard } from "./codevalancheStudioHomeBoardsStore.ts"
import { confirmStudioMixNavigation } from "./codevalancheStudioMixProtection.ts"

/**
 * Every press that puts another conversation on screen asks here first, before it changes or
 * makes anything. Unfinished work says no with a question of its own, which waits in the
 * conversation, so a board over it goes away.
 */
export function mayLeaveStudioConversation(): boolean {
  if (confirmStudioMixNavigation()) return true
  closeCodevalancheStudioHomeBoard()
  return false
}
