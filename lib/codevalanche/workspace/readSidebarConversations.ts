import { z } from "zod"
import { rowIdentity } from "../../core/replyRows.ts"
import { keepExtras } from "../../core/keepExtras.ts"
import { isConversationListRow } from "../../generated/contracts/workspace-routes/conversation-http.ts"
import { conversationList, conversationListFailure } from "../../client-runtime/codevalancheConversationReceipts.ts"
import { CodevalancheModelPreferenceSchema } from "../../ai/codevalancheModelPreference.ts"
import { CodevalancheWorkspaceArchivedConversationProvenanceSchema } from "./schemas/workspaceConversationArchiveSchema.ts"
import { CodevalancheWorkspaceConversationAutomationProvenanceSchema } from "./schemas/workspaceConversationAutomationSchema.ts"
import {
  resolveLegacyWorkspaceConversationTitleSource, WORKSPACE_CONVERSATION_TITLE_SOURCES, type CodevalancheWorkspaceConversationSummary,
} from "./workspaceConversationTypes.ts"

const { id } = rowIdentity.shape
// Native fields and their wire types come from the full and paged writers.
// These domain readers own the extra rules and historical defaults.
const details = z.object({
  titleSource: z.enum(WORKSPACE_CONVERSATION_TITLE_SOURCES).optional(),
  // The engine keeps a choice it can no longer read, so the conversation stays listed; it counts as none.
  modelPreference: CodevalancheModelPreferenceSchema.nullish().catch(null),
  coordinatorIntent: keepExtras(z.object({ admittedRunId: id.nullable() })).optional(),
  automationProvenance: CodevalancheWorkspaceConversationAutomationProvenanceSchema.nullable().default(null),
  archiveRecord: CodevalancheWorkspaceArchivedConversationProvenanceSchema.nullable().default(null),
  projectlessTaskBinding: keepExtras(z.object({
    managed: z.literal(true), conversationId: id, workspaceId: id, workspaceRootDir: z.string().default(""),
  })).nullable().default(null),
})
const sidebarPage = keepExtras(z.object({
  ok: z.literal(true), error: z.never().optional(), workspaceId: id.optional(), conversations: z.array(z.unknown()),
  nextCursor: id.nullish(), totalCount: z.number().int().nonnegative().optional(), paged: z.boolean().optional(),
}))

export function readSidebarConversations(value: unknown, workspaceId: string, transport?: {
  ok: boolean; status?: number | null
}) {
  const status = transport?.status
  const invalid = { ok: false as const, kind: "invalid" as const }
  if (transport?.ok === false || !conversationList(status ?? undefined, value)) {
    return { ok: false as const, kind: conversationListFailure(status, value) }
  }
  const body = sidebarPage.safeParse(value).data
  if (!body || (body.workspaceId !== undefined && body.workspaceId !== workspaceId)) return invalid
  const size = body.conversations.length
  if (body.nextCursor && (body.paged !== true || !size)) return invalid
  if (body.totalCount !== undefined && (body.nextCursor ? body.totalCount <= size : body.totalCount !== size)) return invalid
  const seen = new Set<string>(), repeated = new Set<string>()
  for (const raw of body.conversations) {
    const item = rowIdentity.safeParse(raw).data
    if (!item) continue
    if (seen.has(item.id)) repeated.add(item.id)
    seen.add(item.id)
  }
  const conversations: CodevalancheWorkspaceConversationSummary[] = []
  for (const raw of body.conversations) {
    if (!isConversationListRow(raw) || !seen.has(raw.id) || repeated.has(raw.id) || !raw.title
      || raw.deletedAt != null || (raw.workspaceId !== undefined && raw.workspaceId !== workspaceId)) continue
    const item = details.safeParse(raw).data
    if (!item) continue
    const binding = item.projectlessTaskBinding
    if (binding && (binding.workspaceId !== workspaceId || binding.conversationId !== raw.id)) continue
    conversations.push({
      ...raw, workspaceId, titleSource: item.titleSource ?? resolveLegacyWorkspaceConversationTitleSource(raw.title),
      pinned: raw.pinned ?? false, archived: raw.archived ?? false,
      createdAt: raw.createdAt ?? "", updatedAt: raw.updatedAt ?? "",
      lastRunId: raw.lastRunId ?? null, lastActivityId: raw.lastActivityId ?? null,
      lastActivityOrder: raw.lastActivityOrder ?? null, readAt: raw.readAt ?? null,
      modelId: raw.modelId ?? null, modelPreference: item.modelPreference,
      coordinatorIntent: item.coordinatorIntent, reasoningEffort: raw.reasoningEffort ?? null,
      permissionMode: raw.permissionMode ?? null, internalVoiceParentConversationId: raw.internalVoiceParentConversationId ?? null,
      automationProvenance: item.automationProvenance && { ...raw.automationProvenance, ...item.automationProvenance },
      archiveRecord: item.archiveRecord && { ...raw.archiveRecord, ...item.archiveRecord },
      projectlessTaskBinding: binding, deletedAt: null, forkedAt: raw.forkedAt ?? null,
      forkedFromRunId: raw.forkedFromRunId ?? null, forkedFromMessageId: raw.forkedFromMessageId ?? null,
      forkedFromConversationId: raw.forkedFromConversationId ?? null,
    })
  }
  return { ...body, conversations, incomplete: conversations.length !== size }
}
