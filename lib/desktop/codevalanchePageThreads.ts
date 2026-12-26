/**
 * Comment threads on a page (mandate 8.2). Pure: the host keeps them on disk next to the page, the app and the
 * agent tools read the same shape. Every change here is something the person did with a click in the app or
 * an agent did through `codevalanche_page_reply`; nothing a page posts can produce one.
 */
import { readPageAnchor, relocatePageAnchor, type PageAnchor, type PageSnapshot } from "./codevalanchePageAnchors.ts"
import { PAGE_COMMENT_MAX_LENGTH } from "./codevalanchePageCommentTurn.ts"

export type PageThreadComment = { id: string; author: "person" | "agent"; agentLabel?: string; text: string; at: string }
export type PageThread = {
  id: string
  pageId: string
  /** The element's tag when the thread was opened, for the chip the agent receives. */
  tag: string
  anchor: PageAnchor
  status: "open" | "resolved"
  resolvedBy: "person" | "agent" | null
  sent: { at: string; conversationId: string; turnId: string } | null
  comments: PageThreadComment[]
}

export const PAGE_THREADS_PER_PAGE = 500

const ID = /^[A-Za-z0-9_-]{1,80}$/u
const time = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value))

/** The host counts characters, so an emoji is one; `.length` alone would drop a thread it accepted and kept. */
const tooLong = (text: string) => text.length > PAGE_COMMENT_MAX_LENGTH && [...text].length > PAGE_COMMENT_MAX_LENGTH

function readComment(value: unknown): PageThreadComment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (typeof v.id !== "string" || !ID.test(v.id) || (v.author !== "person" && v.author !== "agent") || !time(v.at)) return null
  if (typeof v.text !== "string" || !v.text.trim() || tooLong(v.text)) return null
  const agentLabel = v.author === "agent" && typeof v.agentLabel === "string" ? v.agentLabel.slice(0, 80) : undefined
  return { id: v.id, author: v.author, ...(agentLabel ? { agentLabel } : {}), text: v.text, at: v.at }
}

/** Reads threads from the host; a malformed thread is left out, never repaired into something else. */
export function readPageThreads(raw: unknown, pageId: string): PageThread[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, PAGE_THREADS_PER_PAGE).flatMap(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return []
    const v = value as Record<string, unknown>
    const anchor = readPageAnchor(v.anchor)
    if (typeof v.id !== "string" || !ID.test(v.id) || v.pageId !== pageId || !anchor) return []
    if (typeof v.tag !== "string" || !/^[a-z][a-z0-9-]{0,23}$/u.test(v.tag)) return []
    if ((v.status !== "open" && v.status !== "resolved") || ![null, "person", "agent"].includes(v.resolvedBy as string | null)) return []
    const sentRaw = v.sent as Record<string, unknown> | null
    const sent = sentRaw && typeof sentRaw === "object" && time(sentRaw.at) && typeof sentRaw.conversationId === "string" && typeof sentRaw.turnId === "string"
      ? { at: sentRaw.at, conversationId: sentRaw.conversationId, turnId: sentRaw.turnId } : null
    if (v.sent !== null && !sent) return []
    const comments = Array.isArray(v.comments) ? v.comments.map(readComment) : []
    if (!comments.length || comments.some(comment => !comment)) return []
    return [{ id: v.id, pageId, tag: v.tag, anchor, status: v.status, resolvedBy: v.status === "open" ? null : v.resolvedBy as "person" | "agent",
      sent, comments: comments as PageThreadComment[] }]
  })
}

export type PlacedPageThreads = {
  /** Open threads first, then resolved, each in the order they appear on the page. */
  placed: { thread: PageThread; element: number }[]
  /** Threads whose place is gone in this version: kept, with their old quote. */
  lost: PageThread[]
}

export function placePageThreads(threads: readonly PageThread[], page: PageSnapshot): PlacedPageThreads {
  const placed: PlacedPageThreads["placed"] = []
  const lost: PageThread[] = []
  for (const thread of threads) {
    const place = relocatePageAnchor(thread.anchor, page)
    if (place.found) placed.push({ thread, element: place.element })
    else lost.push(thread)
  }
  const rank = (thread: PageThread) => thread.status === "open" ? 0 : 1
  placed.sort((a, b) => rank(a.thread) - rank(b.thread) || a.element - b.element)
  lost.sort((a, b) => rank(a) - rank(b))
  return { placed, lost }
}

/** The threads "Send all (N)" sends: open and never sent, in page order. */
export function unsentOpenPageThreads(placed: PlacedPageThreads): PageThread[] {
  return [...placed.placed.map(row => row.thread), ...placed.lost].filter(thread => thread.status === "open" && !thread.sent)
}

/** A reply from the agent the person has not seen yet counts on the Comment button and the page card. */
export function unreadAgentReplies(threads: readonly PageThread[], seenAt: string | null): number {
  const since = seenAt ? Date.parse(seenAt) : -Infinity
  return threads.reduce((count, thread) => count + thread.comments.filter(comment => comment.author === "agent" && Date.parse(comment.at) > since).length, 0)
}
