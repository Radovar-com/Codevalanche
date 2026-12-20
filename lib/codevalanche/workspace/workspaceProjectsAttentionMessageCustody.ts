import { z } from "zod"
import { PROJECTS_ATTENTION_MESSAGE_PREFIX, type ProjectsAttentionMessageAnnotation } from "./workspaceProjectsAttentionMessageAnnotation.ts"

const id = z.string().trim().min(1).max(2048)
const dataSchema = z.object({ workspaceId: id, conversationId: z.string().min(1).max(160),
  messageId: z.string().min(1).max(160).startsWith(PROJECTS_ATTENTION_MESSAGE_PREFIX), blockRef: id, publicationReceiptRef: id,
  body: z.string().min(1), createdAt: z.string().datetime(), memberships: z.array(z.object({ itemId: id,
    requestRevision: z.number().int().positive(), requestReceiptRef: id }).strict()).min(1),
}).strict()
type ProjectsAttentionMessageVerifiedIntent = z.infer<typeof dataSchema> & Readonly<{ isCurrent(): boolean }>
type Data = z.infer<typeof dataSchema>
/** Server-only write context. The authenticated caller supplies the current identity/revision check. */
export type ProjectsAttentionMessagePermit = ProjectsAttentionMessageVerifiedIntent
function assertProjectsAttentionPublicationCurrent(current: () => boolean): void {
  try { const value: unknown = current(); if (value === true) return; void Promise.resolve(value).catch(() => {}) } catch { /* Refusal only. */ }
  throw new Error("projects_attention_publication_revoked")
}
export function readProjectsAttentionMessagePermit(permit: ProjectsAttentionMessagePermit): Data {
  if (!permit || typeof permit.isCurrent !== "function") throw new Error("projects_attention_publication_unverified")
  assertProjectsAttentionPublicationCurrent(permit.isCurrent)
  const { isCurrent: _isCurrent, ...data } = permit
  return dataSchema.parse(data)
}
export function projectsAttentionMessageAnnotation(permit: ProjectsAttentionMessagePermit): ProjectsAttentionMessageAnnotation {
  const data = readProjectsAttentionMessagePermit(permit)
  return { v: 1, kind: "projects_attention", blockRef: data.blockRef, publicationReceiptRef: data.publicationReceiptRef, messageId: data.messageId }
}
type Row = Readonly<{ id: string; conversationId: string; body: string; createdAt: string; role: string; runId?: string | null;
  projectsAttentionBlock?: ProjectsAttentionMessageAnnotation }>
export function assertProjectsAttentionMessageRow(permit: ProjectsAttentionMessagePermit, workspaceId: string, row: Row): void {
  const data = readProjectsAttentionMessagePermit(permit)
  if (workspaceId !== data.workspaceId || row.id !== data.messageId || row.conversationId !== data.conversationId
    || row.body !== data.body || row.createdAt !== data.createdAt || row.role !== "assistant" || row.runId != null
    || JSON.stringify(row.projectsAttentionBlock) !== JSON.stringify(projectsAttentionMessageAnnotation(permit))) {
    throw new Error("projects_attention_message_conflict")
  }
}
