"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { registerCodevalancheBrowserDraftMaterializationOwner } from "./codevalancheStudioBrowserDraftMaterialization.ts"
import { isDraftWorkspaceConversationId } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { codevalancheStudioBrowserConversationTabs } from "./codevalancheStudioBrowserConversationTabs"
import {
  buildCodevalancheStudioConversationBrowserKey,
  handOffCodevalancheStudioConversationBrowserScope,
  isCodevalancheStudioConversationBrowserDraftHandoff,
  mintCodevalancheStudioDraftBrowserScope,
  readCodevalancheStudioConversationBrowserTabsScope,
  type CodevalancheStudioConversationBrowserScopes,
} from "./codevalancheStudioConversationBrowserScope.ts"

/**
 * The Browser tabs of the conversation on screen, and of every other
 * conversation for its own runs (owner, 12 Oct 2026).
 *
 * A page an agent opens for a conversation that is not on screen waits in
 * THAT conversation's tabs; nothing opens by itself (owner, 14 Oct 2026: a
 * pane never opens on its own). The Browser pane shows those tabs once the
 * person comes back to that conversation and opens it.
 */
export function useCodevalancheStudioConversationBrowserScope(input: {
  workspaceId: string | null
  conversationId: string
  conversations: readonly { id: string }[] | undefined
}) {
  const key = buildCodevalancheStudioConversationBrowserKey(input.workspaceId, input.conversationId)
  const [scopes, setScopes] = useState<CodevalancheStudioConversationBrowserScopes>(() => mintCodevalancheStudioDraftBrowserScope({}, key))
  const [shownKey, setShownKey] = useState(key)
  if (shownKey !== key) {
    setShownKey(key)
    // Navigation to an existing identity never adopts a draft's pages.
    setScopes(current => mintCodevalancheStudioDraftBrowserScope(current, key))
  }
  const keyRef = useRef(key)
  keyRef.current = key
  const workspaceIdRef = useRef(input.workspaceId)
  workspaceIdRef.current = input.workspaceId
  const scopesRef = useRef(scopes)
  scopesRef.current = scopes
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => registerCodevalancheBrowserDraftMaterializationOwner((workspaceId, fromConversationId) => {
    if (!isDraftWorkspaceConversationId(fromConversationId)) return null
    const fromKey = buildCodevalancheStudioConversationBrowserKey(workspaceId, fromConversationId)
    const capturedScope = scopesRef.current[fromKey]
    if (!capturedScope) return null
    let consumed = false
    return (toConversationId) => {
      if (consumed || !mounted.current) return
      const current = scopesRef.current
      if (current[fromKey] !== capturedScope || !isCodevalancheStudioConversationBrowserDraftHandoff({
        from: { workspaceId, conversationId: fromConversationId },
        to: { workspaceId, conversationId: toConversationId }, scopes: current, materializedConversationId: toConversationId,
      })) return
      consumed = true
      const toKey = buildCodevalancheStudioConversationBrowserKey(workspaceId, toConversationId)
      const next = mintCodevalancheStudioDraftBrowserScope(handOffCodevalancheStudioConversationBrowserScope(current, fromKey, toKey), keyRef.current)
      // A worker may ask for the new conversation before the router paints it.
      // Publish to that existing read ref synchronously, then render the alias.
      scopesRef.current = next
      setScopes(next)
    }
  }), [])
  return {
    /** Where this conversation's Browser tabs are kept: its own, never another conversation's. */
    browserTabsScope: readCodevalancheStudioConversationBrowserTabsScope(scopes, key),
    /**
     * A conversation's own tabs (null: the one on screen), live whether or
     * not it is on screen, for its run.
     */
    browserTabsOf: useCallback((conversationId: string | null) => {
      const workspaceId = workspaceIdRef.current
      if (!workspaceId) return null
      const target = conversationId === null ? keyRef.current : buildCodevalancheStudioConversationBrowserKey(workspaceId, conversationId)
      return codevalancheStudioBrowserConversationTabs.forConversation(
        readCodevalancheStudioConversationBrowserTabsScope(scopesRef.current, target),
        workspaceId,
      )
    }, []),
  }
}
