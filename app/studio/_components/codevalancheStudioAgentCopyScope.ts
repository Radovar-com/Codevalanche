"use client"

import { useSyncExternalStore } from "react"
import type { CodevalancheStudioPaneLayoutScope } from "./codevalancheStudioPaneLayoutStorage.ts"

/**
 * SOL-24n 0010 (drum-13 on 1.1.74.11): an agent the Coordinator starts works in
 * its own copy of the repository, and its sidebar card already shows that copy.
 * Activity, Changes, Files and Commit & PR in the agent's conversation still
 * read the project folder: in a folder that is not a Git repository they said
 * "not a Git repository yet" and offered Initialize Git, and none of the
 * agent's changes were visible.
 *
 * The open conversation names itself on the project's Git, Files and pull
 * request reads (`agentConversationId`). The server derives the agent's copy
 * from it and works there; a conversation without a copy keeps the project
 * folder. The client never sends a folder.
 */
const CODEVALANCHE_AGENT_COPY_QUERY = "agentConversationId"

let current: CodevalancheStudioPaneLayoutScope | null = null
const listeners = new Set<() => void>()

/** The conversation open in the Studio, for the project it belongs to. */
export function setCodevalancheStudioAgentCopyScope(workspaceId: string | null | undefined, conversationId: string | null | undefined) {
  const next = workspaceId && conversationId ? { workspaceId, conversationId } : null
  if (next?.workspaceId === current?.workspaceId && next?.conversationId === current?.conversationId) return
  current = next
  for (const listener of [...listeners]) listener()
}

function subscribeCodevalancheStudioAgentCopyScope(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The conversation whose copy reads of `workspaceId` follow, or null. */
export function readCodevalancheStudioAgentCopyConversation(workspaceId: string): string | null {
  return current && current.workspaceId === workspaceId ? current.conversationId : null
}

/** For read keys: the reads of `workspaceId` start again when the open conversation changes. */
export function useCodevalancheStudioAgentCopyConversation(workspaceId: string): string | null {
  return useSyncExternalStore(
    subscribeCodevalancheStudioAgentCopyScope,
    () => readCodevalancheStudioAgentCopyConversation(workspaceId),
    () => null,
  )
}

const WORKSPACE_URL = /^\/api\/codevalanche\/workspaces\/([^/?#]+)\/(git|files|studio-files|pull-requests)(?=[/?#]|$)/

/** `url` (a project Git, Files or pull request route) scoped to the open conversation's copy. */
export function scopeCodevalancheAgentCopyUrl(url: string): string {
  const match = WORKSPACE_URL.exec(url)
  if (!match) return url
  let workspaceId: string
  try { workspaceId = decodeURIComponent(match[1]) } catch { return url }
  const conversationId = readCodevalancheStudioAgentCopyConversation(workspaceId)
  if (!conversationId) return url
  const hash = url.indexOf("#")
  const [base, fragment] = hash < 0 ? [url, ""] : [url.slice(0, hash), url.slice(hash)]
  return `${base}${base.includes("?") ? "&" : "?"}${CODEVALANCHE_AGENT_COPY_QUERY}=${encodeURIComponent(conversationId)}${fragment}`
}
