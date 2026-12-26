import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { codevalancheProjectsRoute } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import { readStoredAppModelPreference } from "./containers/studioComposerDraftStorage.ts"
import { fetchStudioAppUiState } from "./containers/studioDurableUiStateClient.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const COORDINATOR_ACTIVATION_TIMEOUT_MS = 35_000

/**
 * Only the owner's explicit click reaches this path; rendering a card reads nothing.
 *
 * `knownWithout`: the sidebar's list already says this project has no
 * Coordinator, so its Projects read (seconds on a busy engine: 11.7 s on
 * 9 Nov 2026, with nothing on screen) is skipped and the Coordinator is made
 * at once. Making it is idempotent per project id (one fixed conversation id
 * per project), so a Coordinator the list had not seen yet is returned, not
 * duplicated.
 */
export async function openProjectCoordinatorConversation(workspaceId: string, signal?: AbortSignal, options: { knownWithout?: boolean } = {}): Promise<string> {
  signal?.throwIfAborted()
  const projectsRoute = codevalancheProjectsRoute(workspaceId)
  if (!options.knownWithout) {
    const response = await requestCodevalancheRoute(projectsRoute, { cache: "no-store", credentials: "same-origin", signal })
    signal?.throwIfAborted()
    const payload: unknown = await response.json()
    signal?.throwIfAborted()
    if (!response.ok || !record(payload) || payload.ok !== true) throw new CodevalancheStudioError("projects_coordinator_unavailable")
    const state = record(payload.state) ? payload.state : null, project = state && record(state.project) ? state.project : null
    const threads = state && record(state.threads) ? state.threads : null
    const coordinator = project?.mode === "coordinator" && typeof project.coordinatorThreadId === "string" && threads
      ? threads[project.coordinatorThreadId] : null
    if (record(coordinator) && typeof coordinator.conversationId === "string" && coordinator.conversationId) return coordinator.conversationId
  }
  // Sol 24 Nov 2026: a Coordinator made without a model of its own followed the
  // model last picked anywhere in the app, so it showed Opus when made and
  // GPT-6.2-Sol on the next visit, before its first message. It is made with
  // the model the person had chosen at that moment, and keeps it. The page's
  // own copy is empty after every restart: the saved one answers then.
  const chosen = readStoredAppModelPreference()
  const saved = chosen?.modelId?.trim() ? null : await fetchStudioAppUiState()
  signal?.throwIfAborted()
  const last = chosen?.modelId?.trim() ? chosen : saved?.lastModelPreference
  const model = saved?.lastModelChoicePreference ? { modelPreference: saved.lastModelChoicePreference }
    : last?.modelId?.trim() ? { modelId: last.modelId.trim(), ...(last.reasoningEffort ? { reasoningEffort: last.reasoningEffort } : {}) } : {}
  const conversationsRoute = codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", workspaceId)
  const created = await requestCodevalancheRoute(conversationsRoute, { method: "POST", credentials: "same-origin", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ coordinator: true, ...model }) })
  signal?.throwIfAborted()
  const result: unknown = await created.json()
  signal?.throwIfAborted()
  if (!created.ok || !record(result) || result.ok !== true || !record(result.conversation) || typeof result.conversation.id !== "string") {
    throw new CodevalancheStudioError("projects_coordinator_unavailable")
  }
  const conversationId = result.conversation.id
  // The coordinator is on from now, not from its first message: its card shows
  // in the sidebar and the settings switch reads "on" (one source: the project).
  // The first message can still activate it when this best-effort call times out.
  await requestCodevalancheRoute(projectsRoute, { method: "POST", credentials: "same-origin", signal,
    timeoutMs: COORDINATOR_ACTIVATION_TIMEOUT_MS,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "open_coordinator", conversationId }) }).catch(() => undefined)
  signal?.throwIfAborted()
  return conversationId
}
