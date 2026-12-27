import { z } from "zod"
import { attentionReply, panelReads } from "../generated/contracts/workspace-routes/panel-reads.ts"
import { isApprovalId, isApprovalScope, operationContracts } from "../generated/contracts/agent-actions/index.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"
import type { ProjectsAttentionStatus } from "./codevalancheProjectsAttentionContracts.ts"

export function codevalancheProjectsRoute(workspaceId: string): string {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects", workspaceId)
}

const id = z.string().min(1).max(2048), revision = z.number().int().nonnegative()
const historicalStatus = ["approved", "answered", "answered_declined", "superseded"] as const satisfies readonly ProjectsAttentionStatus[]
const approvals = operationContracts["runs.approve"].policy.limits
const questions = operationContracts["runs.question"].policy.limits
type ItemLimit = { readonly value: number; readonly unit: "items" }
const questionOptions: ItemLimit = questions.questionOptions
const attentionQuestions: ItemLimit = questions.attentionQuestions
// The shortened card is projected with chars().take(). A prompt can be empty
// when the original request is unworded. Such a card has no inline answer.
function displayText(limit: { readonly value: number; readonly unit: "unicodeScalars" }, required = false) {
  const maxScalars = limit.value
  return z.string().refine(value => (!required || value.length > 0) && value.length <= maxScalars * 2
    && (value.length <= maxScalars || Array.from(value).length <= maxScalars))
}
/** Authorized display of one original occurrence; these fields never grant permission. */
const questionFields = { runId: id, requestId: id, complete: z.boolean(), expiresAt: z.string(),
  questions: z.array(z.object({ id, prompt: displayText(questions.attentionPrompt), header: displayText(questions.attentionHeader).optional(),
    multiSelect: z.boolean(), allowOther: z.boolean(), options: z.array(z.object({ id, label: displayText(questions.attentionOptionLabel, true),
      description: displayText(questions.attentionOptionDescription).optional() }).strict()).max(questionOptions.value),
  }).strict()).min(1).max(attentionQuestions.value),
}
const ProjectsAttentionRequestViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approval"), runId: id, approvalId: id, scope: id,
    command: displayText(approvals.attentionCommand).nullable(), cwd: displayText(approvals.attentionCwd).nullable(), complete: z.boolean(),
    risk: z.enum(["benign", "risky", "unknown", "outside_project"]),
  }).strict(),
  z.object({ kind: z.literal("question"), ...questionFields }).strict(),
  // n10 V5 (C-6 missions request_card): an MCP server's form or link, named by its server. It is answered on
  // its own card in the agent's chat or DECISIONS; here it is shown and opened, never answered inline.
  z.object({ kind: z.literal("elicitation"), ...questionFields, serverName: displayText(questions.attentionServerName, true),
    mode: z.enum(["form", "url"]), requestedAt: z.string().max(64).optional() }).strict(),
])
const nativeBlock = attentionReply.shape.blocks.element
const nativeItem = nativeBlock.shape.items.element
// Earlier engines also return settled rows and delivery state. Keep the
// existing card parser and treat an unsupported occurrence as read-only.
const ProjectsAttentionItemViewSchema = nativeItem.extend({
  itemId: id, requestRevision: nativeItem.shape.requestRevision.min(1), requestReceiptRef: id,
  itemRevision: nativeItem.shape.itemRevision.min(1), status: z.union([nativeItem.shape.status, z.enum(historicalStatus)]),
  label: displayText(approvals.attentionLabel, true), threadId: id, conversationId: id,
  requestEventRef: id.optional(), createdAt: nativeItem.shape.createdAt.optional(),
  request: ProjectsAttentionRequestViewSchema.optional(),
  delivery: z.object({ state: z.enum(["not_applicable", "pending", "delivered", "not_delivered", "unknown"]) }).strict().optional(),
})
const ProjectsAttentionBlockViewSchema = nativeBlock.extend({ blockRef: id, messageId: id, conversationId: id,
  publicationReceiptRef: id, items: z.array(ProjectsAttentionItemViewSchema),
})
export const ProjectsAttentionViewSchema = attentionReply.omit({ ok: true }).extend({
  blocks: z.array(ProjectsAttentionBlockViewSchema),
})
/** A malformed locator is never an external fetch target. */
function isScopedRoute(value: string, expected: string, conversationId: string) {
  try {
    const url = new URL(value, "https://projects.invalid")
    return value.startsWith("/") && url.origin === "https://projects.invalid" && url.pathname === expected
      && url.searchParams.get(panelReads.attention.request.query[0]) === conversationId
  } catch { return false }
}
export const ProjectsAttentionDiscoverySchema = z.object({ scopeKey: id, workspaceId: id,
  conversationId: id.refine(value => Array.from(value).length <= panelReads.attention.limits.conversationScalars),
  readUrl: id, streamUrl: id, materializationRevision: revision.optional(),
}).strict().superRefine((value, context) => {
  const base = codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects/attention", value.workspaceId)
  for (const [key, expected] of [["readUrl", base], ["streamUrl", `${base}/stream`]] as const) {
    if (isScopedRoute(value[key], expected, value.conversationId)) continue
    context.addIssue({ code: "custom", path: [key], message: "Expected the scoped local Projects route" })
  }
})
type AttentionBlock = z.infer<typeof ProjectsAttentionBlockViewSchema>
export type ProjectsAttentionItemView = (AttentionBlock["items"][number] & { unsupported?: never })
  | (Omit<AttentionBlock["items"][number], "request"> & { unsupported: true; request?: never })
export type ProjectsAttentionView = Omit<z.infer<typeof ProjectsAttentionViewSchema>, "blocks"> & {
  blocks: (Omit<AttentionBlock, "items"> & { items: ProjectsAttentionItemView[]; invalidItems?: number })[]
  invalidBlocks?: number
}

// The envelope and every usable occurrence still pass the strict schemas. Bad request
// data must not supply a button, a navigation target or a substitute approval scope.
const attentionEnvelope = ProjectsAttentionViewSchema.extend({ blocks: z.array(z.unknown()) })
const attentionBlock = ProjectsAttentionBlockViewSchema.extend({ items: z.array(z.unknown()) })
const attentionMetadata = ProjectsAttentionItemViewSchema.extend({ request: z.unknown().optional() })

function readAttentionItem(raw: unknown): ProjectsAttentionItemView | null {
  const item = ProjectsAttentionItemViewSchema.safeParse(raw)
  // A Missions row may identify an occurrence without a renderable request.
  // An ordinary conversation link has neither marker and remains usable.
  if (item.success && item.data.status === "unresolved" && !item.data.request && item.data.itemId.startsWith("missions:")
    && (item.data.requestEventRef?.startsWith("native-request:") || /:unavailable:[0-9]+$/u.test(item.data.itemId))) {
    const { request: _request, ...row } = item.data
    return { ...row, unsupported: true }
  }
  if (item.success && (item.data.request?.kind !== "approval" || (isApprovalScope(item.data.request.scope) && isApprovalId(item.data.request.approvalId)))) return item.data
  const metadata = attentionMetadata.safeParse(raw)
  if (!metadata.success) return null
  const { request: _request, ...row } = metadata.data
  return { ...row, unsupported: true }
}

export function readProjectsAttentionView(value: unknown): ProjectsAttentionView {
  const { blocks: input, ...revision } = attentionEnvelope.parse(value)
  const blocks: ProjectsAttentionView["blocks"] = []
  let invalidBlocks = 0
  for (const raw of input) {
    const block = attentionBlock.safeParse(raw)
    if (!block.success) { invalidBlocks++; continue }
    const items: ProjectsAttentionItemView[] = []
    let invalidItems = 0
    for (const candidate of block.data.items) {
      const row = readAttentionItem(candidate)
      if (row) items.push(row)
      else invalidItems++
    }
    blocks.push({ ...block.data, items, ...(invalidItems ? { invalidItems } : {}) })
  }
  return { ...revision, blocks, ...(invalidBlocks ? { invalidBlocks } : {}) }
}
export type ProjectsAttentionDiscovery = z.infer<typeof ProjectsAttentionDiscoverySchema>
export type ProjectsAttentionRevisionHint = Pick<ProjectsAttentionView, "registryRevision" | "materializationRevision">
