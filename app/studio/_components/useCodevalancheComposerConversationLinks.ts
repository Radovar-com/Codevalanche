"use client"

import { useState, type ClipboardEvent } from "react"
import { formatCodevalancheConversationMarkdownLink, readCodevalancheConversationPaste } from "@/lib/codevalanche/workspace/codevalancheConversationLink.ts"

type Link = { title: string; conversationId: string }

/** A pasted chat link waits beside the draft as a chip; the message carries it, so the agent still receives the id. */
export function useCodevalancheComposerConversationLinks(input: {
  readonly selectedWorkspace: { readonly id: string; readonly rootDir: string } | null | undefined
  readonly conversationId: string | null | undefined
  readonly composerDraftStorageSubject?: { readonly tenantId?: string | null; readonly userId?: string | null } | null
}, isolated = false) {
  const { selectedWorkspace: workspace, conversationId } = input
  const subject = isolated ? null : input.composerDraftStorageSubject
  const owner = JSON.stringify([workspace?.id, workspace?.rootDir, conversationId])
  const account = subject?.tenantId && subject.userId && workspace?.id && conversationId ? [subject.tenantId, subject.userId] : null
  // Retain links only while the same signed-in composer is mounted. An unknown
  // account may use the current draft but cannot carry links between drafts.
  const scope = JSON.stringify(account ?? [null, owner])
  const [state, setState] = useState(() => ({ scope, drafts: new Map<string, readonly Link[]>() }))
  if (state.scope !== scope) setState({ scope, drafts: new Map() })
  const links = state.scope === scope ? state.drafts.get(owner) ?? [] : []

  function update(change: (current: readonly Link[]) => readonly Link[]) {
    setState(previous => {
      if (previous.scope !== scope) return previous
      const drafts = new Map(previous.drafts)
      const next = change(drafts.get(owner) ?? [])
      if (next.length) drafts.set(owner, next)
      else drafts.delete(owner)
      return { scope, drafts }
    })
  }
  function onPaste(event: ClipboardEvent<HTMLFormElement>) {
    if (!(event.target instanceof HTMLTextAreaElement) || event.clipboardData.files.length) return
    const link = readCodevalancheConversationPaste(event.clipboardData.getData("text/plain"))
    if (!link) return
    event.preventDefault()
    update(current => [...current.filter(item => item.conversationId !== link.conversationId), link])
  }
  function remove(conversationId: string) {
    update(current => current.filter(link => link.conversationId !== conversationId))
  }
  /** The prompt the send carries. The chips leave with it. */
  function take(prompt: string): string {
    if (!links.length) return prompt
    update(() => [])
    return [prompt.trimEnd(), ...links.map(formatCodevalancheConversationMarkdownLink)].filter(Boolean).join(" ")
  }
  return { links, onPaste, remove, take }
}
