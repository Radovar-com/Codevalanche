/**
 * Whose Browser tabs the Browser pane shows (owner, 12 Oct 2026: the open
 * tabs are the CONVERSATION's, not the project's).
 *
 * The panes are each conversation's too (owner, 14 Oct 2026 afternoon,
 * codevalancheStudioConversationPanes.ts); what the Browser pane shows inside
 * is the conversation on screen's tabs, kept under that conversation's key.
 * A New task gets a scope of its own when it is entered, and the scope moves
 * with it to the conversation the task becomes, so its pages stay as they
 * were and the next New task starts with none.
 *
 * Kept free of React so every transition is unit-tested directly.
 */
import { isDraftWorkspaceConversationId } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

/** Conversation key -> the scope its tabs are kept under, for the conversations that do not use their own key. */
export type CodevalancheStudioConversationBrowserScopes = Readonly<Record<string, string>>

/** Bound on remembered drafts' scopes; the oldest goes first. */
export const CODEVALANCHE_STUDIO_CONVERSATION_BROWSER_SCOPES_MAX = 100

export function buildCodevalancheStudioConversationBrowserKey(workspaceId: string | null, conversationId: string): string {
  return `${workspaceId ?? ""}\u0000${conversationId}`
}

function conversationOf(key: string): string {
  return key.slice(key.indexOf("\u0000") + 1)
}

/** The key a conversation's Browser tabs are kept under: its own, unless it is a New task. */
export function readCodevalancheStudioConversationBrowserTabsScope(scopes: CodevalancheStudioConversationBrowserScopes, key: string): string {
  return (Object.hasOwn(scopes, key) ? scopes[key] : undefined) ?? key
}

function withNewest(scopes: CodevalancheStudioConversationBrowserScopes, key: string, scope: string | null): CodevalancheStudioConversationBrowserScopes {
  const entries = Object.entries(scopes).filter(([entryKey]) => entryKey !== key)
  if (scope !== null) entries.push([key, scope])
  return Object.fromEntries(entries.slice(-CODEVALANCHE_STUDIO_CONVERSATION_BROWSER_SCOPES_MAX))
}

/** Never reused while the page lives, like the Browser tabs kept under it. */
let draftScopeSerial = 0

/** A New task entered for the first time gets a scope of its own; anything else is left as it is. */
export function mintCodevalancheStudioDraftBrowserScope(
  scopes: CodevalancheStudioConversationBrowserScopes,
  key: string,
): CodevalancheStudioConversationBrowserScopes {
  if (Object.hasOwn(scopes, key) || !isDraftWorkspaceConversationId(conversationOf(key))) return scopes
  return withNewest(scopes, key, `${key}\u0000${++draftScopeSerial}`)
}

/**
 * A New task that just became a conversation is the same conversation: its
 * Browser tabs go with it. Recognised as a move from the project's draft to a
 * conversation explicitly identified by the accepted creation. Filtered live
 * summaries are not evidence: archived/existing conversations can be absent.
 */
export function isCodevalancheStudioConversationBrowserDraftHandoff(input: {
  from: { workspaceId: string | null; conversationId: string; listedConversationIds?: ReadonlySet<string> }
  to: { workspaceId: string | null; conversationId: string }
  scopes: CodevalancheStudioConversationBrowserScopes
  materializedConversationId?: string | null
}): boolean {
  const { from, to } = input
  return typeof to.conversationId === "string" && to.conversationId.trim().length > 0
    && isDraftWorkspaceConversationId(from.conversationId)
    && !isDraftWorkspaceConversationId(to.conversationId)
    && from.workspaceId === to.workspaceId
    && input.materializedConversationId === to.conversationId
    && !Object.hasOwn(input.scopes, buildCodevalancheStudioConversationBrowserKey(to.workspaceId, to.conversationId))
}

/** Moves the draft's scope to the conversation it became; the next New task gets a new one. */
export function handOffCodevalancheStudioConversationBrowserScope(
  scopes: CodevalancheStudioConversationBrowserScopes,
  fromKey: string,
  toKey: string,
): CodevalancheStudioConversationBrowserScopes {
  if (!Object.hasOwn(scopes, fromKey)) return scopes
  return withNewest(withNewest(scopes, fromKey, null), toKey, scopes[fromKey])
}
