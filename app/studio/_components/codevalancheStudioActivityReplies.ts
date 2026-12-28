import { z } from "zod"
import { conversationEnvelope } from "../../../lib/generated/contracts/workspace-routes/conversation-http.ts"
import { reviewWire } from "../../../lib/generated/contracts/workspace-routes/review-replies.ts"
import { inboxReply, panelReads, unreadReply } from "../../../lib/generated/contracts/workspace-routes/panel-reads.ts"
import type { CodevalancheActivityInboxReport } from "../../../lib/codevalanche/workspace/workspaceActivityInbox.ts"
import type { CodevalancheStudioActivityContextClientSnapshot as Snapshot } from "./codevalancheStudioActivityContextClient.ts"

// Limits written by scripts/contracts/generate-activity-replies.mjs from the native declarations. Do not edit this block.
const activityReplyPolicy = {
  "documentCodePoints": {
    "accountId": 120,
    "instructions": 12000,
    "conversationId": 160,
    "notes": 12000,
    "recap": 4000,
    "sourceId": 160,
    "pinId": 200,
    "pinMessage": 160,
    "pinLabel": 300,
    "markerId": 200,
    "markerMessage": 160,
    "excerpt": 1000,
    "markerLabel": 300
  },
  "documentItems": {
    "accounts": 100,
    "conversations": 500,
    "pins": 50,
    "markers": 100
  },
  "mutationUtf16": {
    "text": 12000,
    "label": 300,
    "account": 120,
    "message": 160,
    "pin": 200,
    "marker": 200
  },
  "revision": 9007199254740991,
  "step": 1,
  "styles": [
    "highlight",
    "underline"
  ],
  "colors": [
    "yellow",
    "green",
    "blue",
    "purple",
    "red"
  ],
  "refusals": {
    "invalid": 400,
    "missing": 404,
    "conflict": 409,
    "corrupt": 500
  },
  "inbox": {
    "addressCodePoints": 4096,
    "trimmedAddressUtf16": 160,
    "limitCodePoints": 32,
    "queryInteger": 9007199254740991,
    "defaultItems": 50,
    "minItems": 1,
    "maxItems": 50,
    "requestedItems": 40,
    "statuses": [
      "needs_attention",
      "working",
      "error",
      "done"
    ],
    "refusals": {
      "methodNotAllowed": 405,
      "failed": 500
    }
  },
  "review": {
    "digits": 10,
    "maxNumber": 9999999999,
    "states": [
      "open",
      "closed",
      "merged"
    ],
    "refusals": {
      "invalid": 400,
      "unavailable": 422
    }
  }
} as const
const { documentCodePoints: cp, documentItems, review } = activityReplyPolicy
const text = z.string()
const id = text.min(1)
const count = z.number().int().nonnegative()
const revision = count.max(activityReplyPolicy.revision)
const success = z.object({
  ok: z.literal(true), code: z.never().optional(), error: z.never().optional(), errorCode: z.never().optional(), workspaceId: id.optional(),
})

// The detail route can omit review data. Only the fields used in the panel belong here.
const summary = reviewWire.Item.extend({
  ...success.shape,
  pullRequest: z.object({
    number: count.positive().max(review.maxNumber), title: text, state: z.enum(review.states),
    draft: z.boolean(), workspaceId: id.optional(),
  }),
})

export function readConversationPullRequest(value: unknown, workspaceId: string, number: number) {
  const page = summary.safeParse(value).data
  if (!page || (page.workspaceId !== undefined && page.workspaceId !== workspaceId)) return null
  const pr = page.pullRequest
  if (pr.number !== number || (pr.workspaceId !== undefined && pr.workspaceId !== workspaceId)) return null
  return { state: pr.state, title: pr.title, draft: pr.draft }
}

const unreadRow = unreadReply.shape.items.element
const unreadPage = unreadReply.strip().extend({
  ...success.omit({ ok: true }).shape,
  items: z.array(unreadRow.strip().extend({
    workspaceId: unreadRow.shape.workspaceId.min(1), conversationId: unreadRow.shape.conversationId.min(1),
    lastActivityId: unreadRow.shape.lastActivityId.min(1), href: unreadRow.shape.href.min(1),
  })),
})

export async function readUnreadNotifications(response: Response) {
  if (!response.ok || response.status !== panelReads.unread.status) return null
  const body: unknown = await response.json().catch(() => null)
  const page = unreadPage.safeParse(body).data
  if (!page || page.unreadCount !== page.items.length) return null
  const seen = new Set<string>()
  for (const row of page.items) {
    if (page.workspaceId !== undefined && page.workspaceId !== row.workspaceId) return null
    if (!row.workspaceId.trim() || !row.conversationId.trim() || !row.lastActivityId.trim()) return null
    const href = "/studio?workspaceId=" + encodeURIComponent(row.workspaceId) + "&conversationId=" + encodeURIComponent(row.conversationId)
    if (row.href !== href) return null
    seen.add(href)
  }
  const items = page.items.filter((row, index) => page.items.findIndex(other => other.href === row.href) === index)
  return { items, unreadCount: seen.size }
}

const inbox = inboxReply.strip().extend({
  ...success.omit({ ok: true }).shape,
  items: z.array(z.unknown()).max(activityReplyPolicy.inbox.requestedItems),
  // Legacy polls may omit metadata. Count only the rows actually displayed.
  unreadCount: inboxReply.shape.unreadCount.optional().catch(undefined),
  generatedAt: inboxReply.shape.generatedAt.optional().catch(undefined),
  truncated: inboxReply.shape.truncated.optional().catch(undefined),
  currentWorkspaceId: id.optional(), currentConversationId: id.optional(),
})
const inboxRow = inboxReply.shape.items.element
const item = inboxRow.strip().extend({
  id: inboxRow.shape.id.min(1), href: inboxRow.shape.href.min(1),
  workspaceId: inboxRow.shape.workspaceId.min(1), conversationId: inboxRow.shape.conversationId.min(1),
  runId: inboxRow.shape.runId.default(null), driverRunId: inboxRow.shape.driverRunId.default(null),
  lastActivityId: inboxRow.shape.lastActivityId.default(null),
})

export function readActivityInbox(value: unknown, workspaceId: string, current: string): CodevalancheActivityInboxReport | null {
  const page = inbox.safeParse(value).data
  if (!page ||
    (page.workspaceId !== undefined && page.workspaceId !== workspaceId) ||
    (page.currentWorkspaceId !== undefined && page.currentWorkspaceId !== workspaceId) ||
    (page.currentConversationId !== undefined && page.currentConversationId !== current)) return null
  const items = page.items.flatMap(raw => {
    const row = item.safeParse(raw).data
    if (!row || row.workspaceId !== workspaceId || row.conversationId === current ||
      (row.waitingFor === "input" && row.status !== "needs_attention") ||
      row.href !== "/studio?" + new URLSearchParams({ workspaceId, conversationId: row.conversationId })) return []
    return [row]
  })
  // A damaged reply must not publish a fabricated empty inbox.
  if (page.items.length && !items.length) return null
  return {
    items, unreadCount: items.filter(row => row.unread).length,
    generatedAt: page.generatedAt ?? new Date().toISOString(),
    truncated: page.truncated === true || items.length !== page.items.length,
  }
}

const date = z.iso.datetime({ offset: true })
// The native document counts Unicode code points, not UTF-16 code units.
const bounded = (limit: number) => text.refine(s => s.length <= limit * 2 && Array.from(s).length <= limit)
const key = (limit: number) => bounded(limit).min(1)
const pin = z.object({
  id: key(cp.pinId), messageId: key(cp.pinMessage), label: key(cp.pinLabel), done: z.boolean(),
  createdAt: date, updatedAt: date, available: z.boolean(),
})
const marker = pin.extend({
  id: key(cp.markerId), messageId: key(cp.markerMessage), label: key(cp.markerLabel),
  startOffset: count, endOffset: count, excerpt: key(cp.excerpt), style: z.enum(activityReplyPolicy.styles),
  color: z.enum(activityReplyPolicy.colors),
}).refine(row => row.endOffset > row.startOffset)
const context = success.extend({
  conversationId: id.optional(),
  context: z.object({
    workspaceId: id, conversationId: key(cp.conversationId), accountId: key(cp.accountId), revision,
    projectInstructions: bounded(cp.instructions), notes: bounded(cp.notes), updatedAt: date,
    recap: z.discriminatedUnion("status", [
      z.object({ status: z.literal("empty"), text: z.literal(""), sourceMessageId: z.null(), updatedAt: date }),
      z.object({ status: z.literal("ready"), text: key(cp.recap), sourceMessageId: key(cp.sourceId), updatedAt: date }),
    ]),
    pinnedMessages: z.array(z.unknown()).max(documentItems.pins), markers: z.array(z.unknown()).max(documentItems.markers),
  }),
})
const failure = z.object({
  code: text.optional().catch(undefined), errorCode: text.optional().catch(undefined),
  error: text.optional().catch(undefined), currentRevision: revision.optional().catch(undefined),
  details: z.object({ currentRevision: revision }).optional().catch(undefined),
}).transform(({ details, currentRevision, ...error }) => {
  const actual = details?.currentRevision ?? currentRevision
  return actual === undefined ? error : { ...error, currentRevision: actual }
})

export function readActivityContext(
  value: unknown, scope: { workspaceId: string; conversationId: string }, previous?: Snapshot, status?: number,
): { context?: Snapshot; error?: string; code?: string; errorCode?: string; currentRevision?: number } {
  const page = context.safeParse(value).data
  if (!page) return failure.safeParse(value).data ?? {}
  if (!conversationEnvelope(previous ? "save_context" : "read_context", status, value)) return {}
  const snapshot = page.context
  if (snapshot.workspaceId !== scope.workspaceId || snapshot.conversationId !== scope.conversationId ||
    (page.workspaceId !== undefined && page.workspaceId !== scope.workspaceId) ||
    (page.conversationId !== undefined && page.conversationId !== scope.conversationId)) return {}
  const pinnedMessages = snapshot.pinnedMessages.flatMap(raw => pin.safeParse(raw).data ?? [])
  const markers = snapshot.markers.flatMap(raw => marker.safeParse(raw).data ?? [])
  if ((snapshot.pinnedMessages.length && !pinnedMessages.length) || (snapshot.markers.length && !markers.length)) return {}
  // Reads can retain valid siblings. A write must acknowledge the complete new revision.
  if (previous && (snapshot.accountId !== previous.accountId || snapshot.revision !== previous.revision + activityReplyPolicy.step ||
    snapshot.pinnedMessages.length !== pinnedMessages.length || snapshot.markers.length !== markers.length)) return {}
  return { context: { ...snapshot, pinnedMessages, markers } }
}
