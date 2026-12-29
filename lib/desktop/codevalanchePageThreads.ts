/**
 * Comment threads on a page (mandate 8.2). Pure: the host keeps them on disk next to the page, the app and the
 * agent tools read the same shape. Every change here is something the person did with a click in the app or
 * an agent did through `codevalanche_page_reply`; nothing a page posts can produce one.
 */
import { z } from "zod"
import { Comment as ThreadComment, Sent, Thread, ThreadList } from "../generated/contracts/workspace-routes/page-owner-replies.ts"
import { readPageAnchor, relocatePageAnchor, type PageAnchor, type PageSnapshot } from "./codevalanchePageAnchors.ts"
import { PAGE_COMMENT_MAX_LENGTH, PAGE_COMMENT_CHIPS_PER_TURN, type PageCommentTarget } from "./codevalanchePageCommentTurn.ts"

export type PageThreadComment = { id: string; author: "person" | "agent"; agentLabel?: string; text: string; at: string }
export type PageThread = {
  id: string
  pageId: string
  /** The element's tag when the thread was opened, for the chip the agent receives. */
  tag: string
  anchor: PageAnchor
  additionalAnchors?: PageCommentTarget[]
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

const comment = ThreadComment.loose().extend({ agentLabel: z.unknown().optional() })
const thread = Thread.loose().extend({
  anchor: z.unknown(), additionalAnchors: z.unknown().optional(), sent: Sent.loose().nullable(), comments: z.array(z.unknown()),
})
// Legacy lists omit the page id and latest version. Check the id whenever supplied.
const listing = ThreadList.loose().partial({ pageId: true, latestVersion: true }).extend({ threads: z.array(z.unknown()) })

export function readThreadList(value: unknown, pageId: string, status: number) {
  const data = listing.safeParse(value).data
  if (status !== 200 || !data || (data.pageId !== undefined && data.pageId !== pageId)) return null
  return readPageThreads(data.threads, pageId)
}

function readComment(value: unknown): PageThreadComment | null {
  const v = comment.safeParse(value).data
  if (!v) return null
  if (typeof v.id !== "string" || !ID.test(v.id) || (v.author !== "person" && v.author !== "agent") || !time(v.at)) return null
  if (typeof v.text !== "string" || !v.text.trim() || tooLong(v.text)) return null
  const agentLabel = v.author === "agent" && typeof v.agentLabel === "string" ? v.agentLabel.slice(0, 80) : undefined
  return { id: v.id, author: v.author, ...(agentLabel ? { agentLabel } : {}), text: v.text, at: v.at }
}

/** The other elements of the same comment: same version, no element twice. Null refuses the thread. */
function readAdditionalAnchors(raw: unknown, first: PageAnchor): PageCommentTarget[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length >= PAGE_COMMENT_CHIPS_PER_TURN) return null
  const targets: PageCommentTarget[] = []
  for (const item of raw) {
    const anchor = readPageAnchor(item?.anchor)
    if (!anchor || anchor.version !== first.version || typeof item.tag !== "string" || !/^[a-z][a-z0-9-]{0,23}$/u.test(item.tag)) return null
    if (anchor.selector === first.selector || targets.some(other => other.anchor.selector === anchor.selector)) return null
    targets.push({ tag: item.tag, anchor })
  }
  return targets
}

/** Reads threads from the host; a malformed thread is left out, never repaired into something else. */
export function readPageThreads(raw: unknown, pageId: string): PageThread[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, PAGE_THREADS_PER_PAGE).flatMap((value): PageThread[] => {
    const v = thread.safeParse(value).data
    if (!v || !ID.test(v.id) || v.pageId !== pageId || !/^[a-z][a-z0-9-]{0,23}$/u.test(v.tag)) return []
    const anchor = readPageAnchor(v.anchor)
    if (!anchor || (v.status !== "open" && v.status !== "resolved")) return []
    const additionalAnchors = readAdditionalAnchors(v.additionalAnchors, anchor)
    if (!additionalAnchors) return []
    const resolvedBy = v.resolvedBy
    if (resolvedBy !== null && resolvedBy !== "person" && resolvedBy !== "agent") return []
    if (v.sent && !time(v.sent.at)) return []
    const sent = v.sent && { at: v.sent.at, conversationId: v.sent.conversationId, turnId: v.sent.turnId }
    const comments = v.comments.map(readComment).filter(c => c !== null)
    if (!comments.length || comments.length !== v.comments.length) return []
    return [{ id: v.id, pageId, tag: v.tag, anchor, ...(additionalAnchors.length ? { additionalAnchors } : {}), status: v.status,
      resolvedBy: v.status === "open" ? null : resolvedBy, sent, comments }]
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
