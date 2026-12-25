// The picker needs only this projection of durable, project-scoped page records.
export type PublishedPage = {
  pageId: string
  title: string
  supported?: boolean
  latestVersion: number
  createdBy?: { agent: string; conversationId: string | null }
  createdByRunId?: string
}

export function readPublishedPages(rows: unknown): PublishedPage[] {
  if (!Array.isArray(rows)) return []
  return rows.flatMap(row => {
    if (!row || typeof row.pageId !== "string" || typeof row.title !== "string" ||
      !Number.isSafeInteger(row.latestVersion) || row.latestVersion < 1) return []
    return [{
      ...(row.supported === false ? { supported: false } : {}),
      pageId: row.pageId, title: row.title, latestVersion: row.latestVersion,
      ...(typeof row.createdBy?.agent === "string" ? { createdBy: {
        agent: row.createdBy.agent, conversationId: typeof row.createdBy.conversationId === "string" ? row.createdBy.conversationId : null,
      } } : {}),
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

export function readPageDocument(raw: unknown, workspaceId: string, pageId: string, requested: number | null): PageDocument | null {
  if (!raw || typeof raw !== "object" || !("page" in raw) || !("version" in raw) || !("source" in raw) || typeof raw.source !== "string"
    || !("ok" in raw) || raw.ok !== true || !("workspaceId" in raw) || raw.workspaceId !== workspaceId || !("pageId" in raw) || raw.pageId !== pageId) return null
  const detail = raw.page
  const page = readPublishedPages([detail])[0]
  if (!page || page.pageId !== pageId || !detail || typeof detail !== "object" || !("versions" in detail) || !Array.isArray(detail.versions)) return null
  const version = raw.version
  if (typeof version !== "number" || version !== (requested ?? page.latestVersion) || !detail.versions.some(v => v?.version === version)) return null
  const draft = "draft" in raw ? raw.draft : null
  const recovery = requested === null && draft && typeof draft === "object"
    && "pageId" in draft && draft.pageId === pageId && "version" in draft && draft.version === version
    && "requestId" in draft && typeof draft.requestId === "string" && /^[a-zA-Z0-9-]{8,100}$/.test(draft.requestId)
    && "source" in draft && typeof draft.source === "string" && draft.source.trim() ?
    { source: draft.source, recovered: { original: raw.source, requestId: draft.requestId } } : { source: raw.source }
  return { ...page, ...recovery, version, versions: detail.versions.filter(v => Number.isSafeInteger(v?.version) && v.version > 0) }
}
