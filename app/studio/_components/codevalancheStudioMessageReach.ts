"use client"
import { useEffect, useRef } from "react"
import { publishCodevalancheTranscriptRevealRequest } from "./transcript/revealRequest.ts"

/** What a conversation on screen has not read yet of its own history, and its one way to read it. */
type ConversationReader = {
  workspaceId: string | null; conversationId: string | null
  olderRemaining: number; loading: boolean; incomplete: boolean
  requestWhole?: () => void
  /** The message an attempt left in what was read, drawn or folded. */
  messageOfRun?: (runId: string, owner?: boolean) => string | null
}
const readers = new Set<{ readonly current: ConversationReader }>()
const waiting = new Set<() => void>()

/** Called when a conversation on screen has read more, or can read now; the answer stops it. */
export function onCodevalancheStudioMessageReader(changed: () => void): () => void {
  waiting.add(changed)
  return () => { waiting.delete(changed) }
}

/** A transcript says what it can still read, for a link to one of its old messages. */
export function useCodevalancheStudioMessageReader(reader: ConversationReader): void {
  const latest = useRef(reader); latest.current = reader
  useEffect(() => { readers.add(latest); return () => { readers.delete(latest) } }, [])
  const { workspaceId, conversationId, olderRemaining, loading, incomplete } = reader, asks = !!reader.requestWhole
  useEffect(() => { for (const changed of [...waiting]) changed() }, [workspaceId, conversationId, olderRemaining, loading, incomplete, asks])
}

/**
 * F07/P03: brings one message of a conversation, or what one attempt wrote, into its transcript: the folded turns open as far as it, and history
 * that was never read is asked for once (again only while each answer brings more). `true` while an answer is awaited.
 */
export function createCodevalancheStudioMessageReach(target: { workspaceId: string; conversationId: string } & ({ messageId: string } | { runId: string; owner?: boolean })): () => boolean {
  let asked: number | null = null, answered = false
  return () => {
    const reader = [...readers].map(entry => entry.current).find(entry => entry.workspaceId === target.workspaceId && entry.conversationId === target.conversationId)
    const written = "runId" in target ? reader?.messageOfRun?.(target.runId, target.owner) ?? null : null
    // A saved message is an entry named `message:<id>`; one just written has its own id.
    const names = "messageId" in target ? [target.messageId, `message:${target.messageId}`] : written ? [written] : []
    for (const messageId of names) publishCodevalancheTranscriptRevealRequest({ conversationKey: target.conversationId, messageId })
    if (written) return false
    if (!reader) return false
    if (reader.loading) { answered = true; return true }
    if (reader.incomplete || reader.olderRemaining <= 0 || !reader.requestWhole) return false
    if (asked !== null && !answered) return true
    if (asked !== null && reader.olderRemaining >= asked) return false
    asked = reader.olderRemaining; answered = false
    reader.requestWhole()
    return true
  }
}
