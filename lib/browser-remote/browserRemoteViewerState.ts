import {
  createEmptyStudioAppUiStateDocument,
  createEmptyStudioWorkspaceUiStateDocument,
  StudioAppUiStateDocumentSchema,
  StudioUiComposerDraftSchema,
  StudioWorkspaceUiStateDocumentSchema,
} from "../codevalanche/studio/studioUiStateDocument.ts"
import type { BrowserRemoteApplicationRequest } from "./browserRemoteFetch.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

export type BrowserRemoteViewerScope = { bridgeId: string; tenantId: string; userId: string }
const appFields = new Set(["lastModelPreference", "collapsedProjectIds", "sidebarCollapsed", "sidebarOrganizerState", "rendererPreferences"])
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value))
const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })

/** Viewer drafts/layout stay in this browser, scoped by actual bound PC ids. */
export function createBrowserRemoteViewerState(storage: Pick<Storage, "getItem" | "setItem">, getScope: () => BrowserRemoteViewerScope | null) {
  return (request: BrowserRemoteApplicationRequest): Response | null => {
    const app = request.path === codevalancheRoutePath("/api/codevalanche/studio-ui-state")
    const workspaceMatch = /^\/api\/codevalanche\/workspaces\/([^/]+)\/studio-ui-state$/u.exec(request.path)
    if (!app && !workspaceMatch) return null
    const scope = getScope()
    if (!scope) return response({ ok: false, error: "browser_remote_viewer_scope_unknown" }, 503)
    if (!["GET", "PATCH"].includes(request.method) || request.query.size) return response({ ok: false, error: "browser_remote_viewer_request_invalid" }, 400)
    try {
      const prefix = `codevalanche-browser-viewer:v1:${JSON.stringify([scope.bridgeId, scope.tenantId, scope.userId])}:`
      const workspaceId = workspaceMatch ? decodeURIComponent(workspaceMatch[1]!) : null
      if (workspaceId && (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/u.test(workspaceId) || workspaceId.includes(".."))) return response({ ok: false, error: "browser_remote_viewer_request_invalid" }, 400)
      const key = `${prefix}${workspaceId ? `workspace:${workspaceId}` : "app"}`
      const stored = storage.getItem(key)
      const raw: unknown = stored === null ? null : JSON.parse(stored)
      if (app) {
        const old = raw === null ? null : StudioAppUiStateDocumentSchema.parse(raw)
        if (request.method === "GET") return response({ ok: true, studioUiState: old })
        if (!object(request.body) || !Object.keys(request.body).length || Object.keys(request.body).some(key => !appFields.has(key))) return response({ ok: false, error: "browser_remote_viewer_patch_invalid" }, 400)
        const previous = old ?? createEmptyStudioAppUiStateDocument(scope)
        const next = StudioAppUiStateDocumentSchema.safeParse({ ...previous, ...request.body,
          rendererPreferences: { ...previous.rendererPreferences, ...(object(request.body.rendererPreferences) ? request.body.rendererPreferences : {}) }, updatedAt: new Date().toISOString() })
        if (!next.success) return response({ ok: false, error: "browser_remote_viewer_patch_invalid" }, 400)
        storage.setItem(key, JSON.stringify(next.data))
        return response({ ok: true, studioUiState: next.data })
      }
      const previous = raw === null ? createEmptyStudioWorkspaceUiStateDocument({ workspaceId: workspaceId! }) : StudioWorkspaceUiStateDocumentSchema.parse(raw)
      if (request.method === "GET") return response({ ok: true, workspaceId, composerDrafts: previous.composerDrafts })
      const patch = request.body
      if (!object(patch) || Object.keys(patch).some(key => !["conversationId", "composerDraft"].includes(key)) || typeof patch.conversationId !== "string" || !patch.conversationId.trim() || patch.conversationId.length > 200) return response({ ok: false, error: "browser_remote_viewer_patch_invalid" }, 400)
      const parsed = patch.composerDraft === null ? null : StudioUiComposerDraftSchema.safeParse(patch.composerDraft)
      if (parsed && !parsed.success) return response({ ok: false, error: "browser_remote_viewer_patch_invalid" }, 400)
      const drafts = { ...previous.composerDrafts }
      const cleared = { ...previous.composerDraftClearedAt }
      const conversationId = patch.conversationId
      const now = new Date().toISOString()
      if (parsed === null) { delete drafts[conversationId]; cleared[conversationId] = now }
      else if (parsed.success && parsed.data.updatedAt > (cleared[conversationId] ?? "") && parsed.data.updatedAt >= (drafts[conversationId]?.updatedAt ?? "")) drafts[conversationId] = parsed.data
      const next = StudioWorkspaceUiStateDocumentSchema.safeParse({ ...previous, composerDrafts: drafts, composerDraftClearedAt: cleared, updatedAt: now })
      if (!next.success || Object.keys(drafts).length > 250) return response({ ok: false, error: "browser_remote_viewer_patch_invalid" }, 400)
      storage.setItem(key, JSON.stringify(next.data))
      return response({ ok: true, workspaceId, composerDrafts: next.data.composerDrafts })
    } catch { return response({ ok: false, error: "browser_remote_viewer_storage_unknown" }, 503) }
  }
}
