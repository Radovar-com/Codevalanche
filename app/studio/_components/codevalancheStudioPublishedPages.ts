import { z } from "zod"
import { Author, Page, PageDetail, Version } from "../../../lib/generated/contracts/workspace-routes/page-owner-replies.ts"

// The picker needs only this projection of durable, project-scoped page records.
export type PublishedPage = {
  pageId: string
  title: string
  supported?: boolean
  latestVersion: number
  createdBy?: { agent: string; conversationId: string | null }
  createdByRunId?: string
}

const pageHeader = Page.pick({ pageId: true, title: true, latestVersion: true }).loose().extend({
  createdBy: Author.loose().extend({ conversationId: Author.shape.conversationId.catch(null) }).optional().catch(undefined),
  createdByRunId: Page.shape.createdByRunId.catch(undefined),
})

export function readPublishedPages(rows: unknown): PublishedPage[] {
  if (!Array.isArray(rows)) return []
  return rows.flatMap(raw => {
    const row = pageHeader.safeParse(raw).data
    if (!row || row.latestVersion < 1) return []
    return [{
      ...(row.supported === false ? { supported: false } : {}),
      pageId: row.pageId, title: row.title, latestVersion: row.latestVersion,
      ...(row.createdBy ? { createdBy: { agent: row.createdBy.agent, conversationId: row.createdBy.conversationId } } : {}),
      ...(typeof row.createdByRunId === "string" ? { createdByRunId: row.createdByRunId } : {}),
    }]
  })
}

/** A page whose file could not be read: listed by the name it still has, never opened. */
export type DamagedPage = { pageId: string; title: string | null }

export function readDamagedPages(rows: unknown): DamagedPage[] {
  if (!Array.isArray(rows)) return []
  return rows.flatMap(row => row?.damaged === true && typeof row.pageId === "string" && row.pageId
    ? [{ pageId: row.pageId, title: typeof row.title === "string" && row.title ? row.title : null }] : [])
}

export type PageVersion = { version: number; summary?: string | null; by?: { kind?: string; restoredFrom?: number } | null; checks?: { ok: boolean; timedOut?: boolean; unavailable?: boolean; scriptErrors?: string[] } | null }
export type PageDocument = PublishedPage & { source: string; recovered?: { original: string; requestId: string }; version: number; versions: PageVersion[] }

// Earlier pages can lack projectId and individual version metadata. A damaged
// neighbour must not obscure the version the person selected.
const document = PageDetail.loose().extend({
  page: pageHeader.extend({ projectId: Page.shape.projectId.optional(), versions: z.array(z.unknown()) }),
})
const revision = Version.pick({ version: true }).loose().extend({
  summary: Version.shape.summary.optional().catch(null),
  by: z.object({ kind: z.string().optional(), restoredFrom: Version.shape.version.optional() }).loose().nullish().catch(null),
  checks: z.object({
    ok: z.boolean(), timedOut: z.boolean().optional(), unavailable: z.boolean().optional(),
    scriptErrors: z.array(z.string()).optional(),
  }).loose().nullish().catch(null),
})

export function readPageDocument(value: unknown, workspaceId: string, pageId: string, requested: number | null): PageDocument | null {
  const raw = document.safeParse(value).data
  if (!raw || raw.workspaceId !== workspaceId || raw.pageId !== pageId || raw.page.pageId !== pageId ||
    (raw.page.projectId !== undefined && raw.page.projectId !== workspaceId)) return null
  const page = readPublishedPages([raw.page])[0]
  if (!page || raw.version !== (requested ?? page.latestVersion)) return null
  const versions = raw.page.versions.flatMap(item => {
    const row = revision.safeParse(item).data
    return row && row.version > 0 ? [row] : []
  })
  const version = raw.version
  if (!versions.some(row => row.version === version)) return null
  const draft = "draft" in raw ? raw.draft : null
  const recovery = requested === null && draft && typeof draft === "object"
    && "pageId" in draft && draft.pageId === pageId && "version" in draft && draft.version === version
    && "requestId" in draft && typeof draft.requestId === "string" && /^[a-zA-Z0-9-]{8,100}$/.test(draft.requestId)
    && "source" in draft && typeof draft.source === "string" && draft.source.trim() ?
    { source: draft.source, recovered: { original: raw.source, requestId: draft.requestId } } : { source: raw.source }
  return { ...page, ...recovery, version, versions }
}
