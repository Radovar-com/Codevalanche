import { resolveCodevalancheStudioConversationRoute } from '../../codevalancheStudioRouteResolution.ts'
import type { CodevalancheWorkspaceConversationSummary } from '../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts'
import { codevalancheRoutePath } from '../../../../lib/generated/contracts/workspace-routes/index.ts'

type Fetcher = (url: string, init: RequestInit) => Promise<Response>

/**
 * The boot asks the saved-session route for the selection only: which project
 * and conversation to open. The full plan (last run, its liveness and the
 * `git status` of its folder) is the recovery card's read, not the window's
 * (speed audit item 6, 2026-11-08).
 */
export const CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL = `${codevalancheRoutePath("/api/codevalanche-desktop/session-recovery")}?scope=selection`

/** One bootstrap only: share reads without retaining account data across loads. */
export function createCodevalancheStudioBootstrapReadAhead(input: {
  fetcher: Fetcher
  searchParams: URLSearchParams
}): Fetcher {
  const reads = new Map<string, Promise<Response>>()
  const requestedWorkspace = input.searchParams.get('workspaceId')?.trim()
  const requestedConversation = input.searchParams.get('conversationId')?.trim()
  const recoveryUrl = CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL
  // Called without a receiver: the browser's fetch refuses any object but window.
  const fetcher = input.fetcher
  const start = (url: string, init: RequestInit): Promise<Response> => {
    const existing = reads.get(url)
    if (existing) return existing
    const pending = Promise.resolve().then(() => {
      init.signal?.throwIfAborted()
      return fetcher(url, init)
    })
    reads.set(url, pending)
    // Speculation can fail before its consumer reaches the ordinary error path.
    void pending.catch(() => {})
    return pending
  }
  return async (url, init) => {
    const pending = start(url, init)
    if (url === codevalancheRoutePath("/api/codevalanche/workspaces") && !requestedWorkspace) start(recoveryUrl, init)
    // A link that names its project and conversation (every project switch) has
    // nothing to wait for: its manifest, list and transcript are read together
    // with the project list instead of one after another (owner, 8 Nov 2026:
    // switching project took three round trips before anything moved).
    if (url === codevalancheRoutePath("/api/codevalanche/workspaces") && requestedWorkspace) {
      const resource = codevalancheRoutePath("/api/codevalanche/workspaces/:param", requestedWorkspace)
      start(resource, init)
      start(`${resource}/conversations?archived=include`, init)
      if (requestedConversation) {
        start(`${resource}/conversation?slice=1&conversationId=${encodeURIComponent(requestedConversation)}&limit=80`, init)
      }
    }
    const manifest = /^\/api\/codevalanche\/workspaces\/([^/?]+)$/u.exec(url)
    if (manifest) {
      const conversations = start(`${url}/conversations?archived=include`, init)
      void (async () => {
        const response = await conversations
        if (!response.ok) return
        const body = await response.clone().json() as { ok?: boolean; conversations?: CodevalancheWorkspaceConversationSummary[] }
        if (body.ok !== true || !Array.isArray(body.conversations)) return
        const rows = body.conversations
        let conversationId = requestedConversation
        if (!requestedWorkspace && !conversationId) {
          const savedResponse = await start(recoveryUrl, init)
          if (savedResponse.ok) {
            const saved = await savedResponse.clone().json() as {
              ok?: boolean; configured?: boolean
              plan?: { session?: { project?: { workspaceId?: string }; conversationId?: string } }
            }
            if (saved.ok === true && saved.configured === true && saved.plan?.session?.project?.workspaceId === decodeURIComponent(manifest[1]!)) {
              conversationId = saved.plan.session.conversationId || undefined
            }
          }
        }
        const route = resolveCodevalancheStudioConversationRoute({
          conversations: rows.filter(row => !row.archived),
          archivedConversations: rows.filter(row => row.archived),
          requestedConversationId: conversationId,
        })
        if (route.kind !== 'missing') {
          start(`${url}/conversation?slice=1&conversationId=${encodeURIComponent(route.conversationId)}&limit=80`, init)
        }
      })().catch(() => {})
    }
    // The loader retains the same status/schema/error checks and owns its body.
    return (await pending).clone()
  }
}
