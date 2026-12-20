import type { CodevalancheStudioShellProps } from "../../app/studio/_components/codevalancheStudioShellProps.ts"
import { BrowserRemoteError, isBrowserRemoteError } from "./browserRemoteErrors.mjs"
import type { BrowserRemoteTransport } from "./browserRemoteTransportContracts.ts"
import type { BrowserRemoteStudioBootstrapReply } from "./browserRemoteBootstrapContracts.ts"

export type BrowserRemoteBootstrapState = {
  status: "loading" | "ready" | "unavailable"
  props: CodevalancheStudioShellProps | null
  error: string | null
  pcIdentity: BrowserRemoteStudioBootstrapReply["pcIdentity"] | null
  revision: string | null
  /** Local successful load generation; identical PC payload bytes still revalidate panels. */
  loadRevision?: number
}
const routeParameters = ["workspaceId", "conversationId", "path", "tab", "project", "spec", "projectScoped"] as const
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value))
const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
export function validateBrowserRemoteShellProps(value: unknown): CodevalancheStudioShellProps {
  const invalid = () => { throw new BrowserRemoteError("browser_remote_bootstrap_invalid") }
  if (!record(value) || !record(value.composerDraftStorageSubject)) return invalid()
  if (!id(value.composerDraftStorageSubject.tenantId) || !id(value.composerDraftStorageSubject.userId)) return invalid()
  if (!Array.isArray(value.workspaces) || !value.workspaces.every(workspace => record(workspace) && id(workspace.id))) return invalid()
  if (!["preview", "code"].includes(String(value.initialTab)) || typeof value.initialTabRequested !== "boolean") return invalid()
  if (value.missingIdentity !== null && (!record(value.missingIdentity) || !["workspace", "conversation"].includes(String(value.missingIdentity.kind)) || !id(value.missingIdentity.id))) return invalid()
  if (value.selected !== null) {
    const selected = value.selected
    if (!record(selected) || !record(selected.workspace) || !id(selected.workspace.id) || !id(selected.workspace.rootDir)) return invalid()
    if (!Array.isArray(selected.conversationSummaries) || !Array.isArray(selected.tree) || !Array.isArray(selected.agentLoopHistory)) return invalid()
    if (!id(selected.selectedConversationId) || typeof selected.selectedConversationArchived !== "boolean" || typeof selected.selectedPathRequested !== "boolean") return invalid()
    if (!record(selected.conversationReport) || !Array.isArray(selected.conversationReport.entries)) return invalid()
    if (typeof selected.activityLedgerEnabled !== "boolean" || typeof selected.previewInspectorEnabled !== "boolean") return invalid()
    // An omitted field is unknown, even where a *real* null is a legitimate
    // deferred resource. Do not turn incomplete bootstrap into empty success.
    for (const field of ["selectedPath", "selectedFileContent", "selectedFileUnsupported", "previewSession", "latestReviewCompare", "latestWorkspaceSnapshotId", "latestReviewRunId", "workspaceDurability", "intakeReport", "startProvenance", "activityLedgerReport", "studioModelPreference"]) {
      if (!(field in selected)) return invalid()
    }
  }
  return value as CodevalancheStudioShellProps
}
export function createBrowserRemoteBootstrap(transport: Pick<BrowserRemoteTransport, "request" | "state">) {
  let state: BrowserRemoteBootstrapState = { status: "loading", props: null, error: null, pcIdentity: null, revision: null, loadRevision: 0 }
  const listeners = new Set<() => void>()
  const publish = (next: BrowserRemoteBootstrapState) => { state = next; for (const listener of listeners) listener() }
  let revision = 0
  let pending: AbortController | null = null
  return {
    get state() { return state },
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    async load(query: URLSearchParams) {
      const requestRevision = ++revision
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      publish({ ...state, status: "loading", error: null })
      try {
        const params: Record<string, string> = {}
        for (const key of routeParameters) {
          const values = query.getAll(key)
          if (values.length > 1) throw new BrowserRemoteError("browser_remote_bootstrap_invalid")
          if (values[0] !== undefined) params[key] = values[0]
        }
        const reply = await transport.request({ method: "POST", path: "/companion/browser/dispatch", body: { operationId: "studio.bootstrap", params }, signal: controller.signal })
        if (revision !== requestRevision || controller.signal.aborted) return
        if (reply.status < 200 || reply.status >= 300) {
          publish({ ...state, status: "unavailable", error: `browser_remote_bootstrap_refused_${reply.status}` })
          return
        }
        const body = reply.body
        if (!record(body) || body.ok !== true || body.version !== 1 || !record(body.pcIdentity) || !id(body.pcIdentity.bridgeId) || body.pcIdentity.bridgeId !== transport.state.bridgeId || !id(body.revision)
          || !id(body.pcIdentity.displayName)) throw new BrowserRemoteError("browser_remote_bootstrap_invalid")
        const props = validateBrowserRemoteShellProps(body.shellProps)
        if (body.pcIdentity.tenantId !== props.composerDraftStorageSubject.tenantId || body.pcIdentity.userId !== props.composerDraftStorageSubject.userId) throw new BrowserRemoteError("browser_remote_bootstrap_invalid")
        publish({ status: "ready", props, error: null, pcIdentity: body.pcIdentity as BrowserRemoteStudioBootstrapReply["pcIdentity"], revision: body.revision, loadRevision: requestRevision })
      } catch (error) {
        if (revision !== requestRevision || controller.signal.aborted) return
        const knownInvalid = isBrowserRemoteError(error, "browser_remote_bootstrap_invalid")
        publish({ ...state, status: "unavailable", error: knownInvalid ? "browser_remote_bootstrap_invalid" : "browser_remote_bootstrap_unavailable" })
      } finally {
        if (pending === controller) pending = null
      }
    },
    suspend: (reason: string) => {
      revision += 1
      pending?.abort()
      pending = null
      publish({ ...state, status: "unavailable", error: reason })
    },
  }
}