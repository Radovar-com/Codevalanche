"use client"

import { useState, type ClipboardEvent } from "react"
import { formatCodevalancheConversationMarkdownLink, readCodevalancheConversationPaste } from "@/lib/codevalanche/workspace/codevalancheConversationLink.ts"

type Link = { title: string; conversationId: string }

/** A pasted chat link waits beside the draft as a chip; the message carries it, so the agent still receives the id. */
export function useCodevalancheComposerConversationLinks(owner: string) {
  const [state, setState] = useState<{ owner: string; links: readonly Link[] }>({ owner, links: [] })
  const links = state.owner === owner ? state.links : []
  function onPaste(event: ClipboardEvent<HTMLFormElement>) {
    if (!(event.target instanceof HTMLTextAreaElement) || event.clipboardData.files.length) return
    const link = readCodevalancheConversationPaste(event.clipboardData.getData("text/plain"))
    if (!link) return
    event.preventDefault()
    setState({ owner, links: [...links.filter(item => item.conversationId !== link.conversationId), link] })
  }
  function remove(conversationId: string) {
    setState({ owner, links: links.filter(link => link.conversationId !== conversationId) })
  }
  /** The prompt the send carries. The chips leave with it. */
  function take(prompt: string): string {
    if (!links.length) return prompt
    setState({ owner, links: [] })
    return [prompt.trimEnd(), ...links.map(formatCodevalancheConversationMarkdownLink)].filter(Boolean).join(" ")
  }
  return { links, onPaste, remove, take }
}
