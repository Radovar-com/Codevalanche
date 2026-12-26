import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL, createCodevalancheStudioBootstrapReadAhead } from './codevalancheStudioBootstrapReadAhead.ts'
import { isPermanentlyDeletedConversation, isTransientStudioReadFailure, readStudioJson, StudioReadFailure } from './codevalancheStudioReadRecovery.ts'
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { buildWorkspacePromptTemplateProjectIntake } from "../../../../lib/codevalanche/workspace/workspaceProjectIntake.ts"
import type { CodevalancheWorkspaceConversationSummary } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary, CodevalancheWorkspaceManifest } from "../../../../lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheWorkspaceConversationSlicePayload } from "../../../../lib/codevalanche/workspace/workspaceConversationSliceTypes.ts"
import type { CodevalancheWorkspaceStudioModelPreference } from "../../../../lib/codevalanche/workspace/workspaceSchemas.ts"
import { resolveWorkspaceConversationReportEntryWindow } from "../../../../lib/codevalanche/workspace/workspaceConversationEntryBound.ts"
import {
  resolveCodevalancheStudioConversationRoute,
  resolveCodevalancheStudioWorkspaceRoute,
} from "../../codevalancheStudioRouteResolution.ts"
import {
  buildCodevalancheStudioStartProvenance,
  hasCodevalancheStudioStartProvenance,
} from "../start/codevalancheStudioStartProvenance.ts"
import type { CodevalancheStudioShellProps } from "../codevalancheStudioShellProps.ts"
import { parseConversationListRevision, type StudioConversationList } from "./codevalancheStudioVisibleRead.ts"
import { wasCodevalancheStudioWorkspaceRemoved } from "../codevalancheStudioProjectTabsStore.ts"
import { withoutCodevalancheStudioRemovedWorkspaces } from "../codevalancheStudioRemovedWorkspaces.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import type { CodevalancheAccountSubject } from "../../../../lib/codevalanche/session/sessionTypes.ts"

export type CodevalancheStudioBootstrapSubject = CodevalancheAccountSubject

export type CodevalancheStudioBootstrapResult =
  | { kind: "ready"; props: CodevalancheStudioShellProps; conversationList?: StudioConversationList; permanentlyDeleted?: true; folderGone?: true; projectNotFound?: true; deletionConfirmed?: () => boolean }
  | { kind: "redirect"; href: string }
  | { kind: "not-found" }

type BootstrapInput = {
  searchParams: URLSearchParams
  parallelReads?: boolean
  signal?: AbortSignal
  /** The shared renderer session is already verified by /auth/session. */
  subject?: CodevalancheStudioBootstrapSubject
  fetcher?: (url: string, init: RequestInit) => Promise<Response>
  now?: () => string
  /** The project this window shows now: when the list no longer has it, its own address says whether it is gone. */
  shownWorkspaceId?: string
}

type TranscriptPayload = {
  slice: CodevalancheWorkspaceConversationSlicePayload
  page?: { total?: number; olderRemaining?: number }
}
type BootstrapWorkspace = {
  workspace: CodevalancheWorkspaceManifest
  studioModelPreference: CodevalancheWorkspaceStudioModelPreference | null
}

/**
 * The static entry's first selection, assembled entirely through existing GET
 * resources. Nothing is published until the durable route and the complete
 * conversation agree, so no temporary workspace can create Tasks on mount.
 * The ordinary SSR page continues to own its original loader unchanged.
 */
const projectRecord = (id: string) => codevalancheRoutePath("/api/codevalanche/workspaces/:param", id)

export async function loadCodevalancheStudioBootstrap(input: BootstrapInput): Promise<CodevalancheStudioBootstrapResult> {
  const params = input.searchParams
  const tab = params.get("tab") ?? undefined
  if (tab && tab !== "preview" && tab !== "code" && tab !== "changes") return { kind: "not-found" }

  const request = input.fetcher ?? codevalancheRouteFetch
  const fetcher = input.parallelReads
    ? createCodevalancheStudioBootstrapReadAhead({ fetcher: request, searchParams: params })
    : request
  const checkActive = () => input.signal?.throwIfAborted()
  async function read<T>(url: string, receiveHeaders?: (headers: Headers) => void, transport = fetcher): Promise<T> {
    checkActive()
    return readStudioJson<T>(url, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: input.signal,
    }, receiveHeaders ? async (url, init) => {
      const response = await transport(url, init)
      receiveHeaders(response.headers)
      return response
    } : transport)
  }

  const subject = input.subject ?? (await read<{ session: CodevalancheStudioBootstrapSubject }>(codevalancheRoutePath("/api/codevalanche/auth/session"))).session
  if (!subject?.tenantId || !subject.userId) throw new Error("studio_bootstrap_identity_unavailable")
  const { workspaces: listed, unavailableWorkspaces: unavailable = [] } = await read<{
    workspaces: CodevalancheWorkspaceSummary[]; unavailableWorkspaces?: CodevalancheWorkspaceSummary[]
  }>(codevalancheRoutePath("/api/codevalanche/workspaces"))
  if (!Array.isArray(listed)) throw new Error("studio_bootstrap_workspace_list_unavailable")
  // Bug 9: an answer that left the server before a delete does not bring the project back.
  // A project whose folder is not where it was keeps its place in every list; it opens on the reason.
  const workspaces = withoutCodevalancheStudioRemovedWorkspaces(unavailable.length > 0 ? [...listed, ...unavailable] : listed)
  const openable = workspaces.filter(workspace => !workspace.folderProblem)
  const projectId = params.get("project")?.trim()
  const projectContext = projectId ? { projectId, specId: params.get("spec")?.trim() || null } : null
  let workspaceId = params.get("workspaceId")?.trim() || undefined
  let conversationId = params.get("conversationId")?.trim() || undefined
  let restoredConversationId: string | undefined

  // Exactly the SSR precedence: an explicit workspace never borrows a saved
  // conversation. A conversation-only link can use the saved workspace.
  if (!workspaceId) {
    try {
      const recovery = await read<{
        configured?: boolean
        plan?: { session?: { project?: { workspaceId?: string } | null; conversationId?: string | null } }
      }>(CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL)
      const saved = recovery.configured === true ? recovery.plan?.session : null
      const savedWorkspaceId = saved?.project?.workspaceId
      // A temporarily incomplete registry must not silently replace the saved
      // project with the first unrelated one. Its missing state remains scoped.
      // A project known to be gone (deleted here, or not found after the wait)
      // is not the selection: the window opens without it.
      if (savedWorkspaceId && !wasCodevalancheStudioWorkspaceRemoved(savedWorkspaceId)) {
        workspaceId = savedWorkspaceId
        conversationId ??= saved?.conversationId || undefined
        restoredConversationId = typeof conversationId === "string" ? conversationId.trim() : undefined
      }
    } catch (error) {
      checkActive()
      // A failed recovery read is not evidence that an older project is the
      // user's current selection. Only an absent optional route is empty.
      if (!(error instanceof StudioReadFailure) || error.status !== 404) throw error
    }
  }

  const workspaceRoute = resolveCodevalancheStudioWorkspaceRoute({
    // "Just open something" skips a project this window already gave up on.
    workspaces: workspaceId ? openable : openable.filter(workspace => !wasCodevalancheStudioWorkspaceRemoved(workspace.id)),
    requestedWorkspaceId: workspaceId,
    projectContext,
  })
  const props: CodevalancheStudioShellProps = {
    composerDraftStorageSubject: { tenantId: subject.tenantId, userId: subject.userId },
    workspaces,
    selected: null,
    missingIdentity: null,
    initialTab: tab === "code" ? "code" : tab === "changes" ? "changes" : "preview",
    initialTabRequested: Boolean(tab),
    initialProjectScopedDraft: params.get("projectScoped") === "1",
    projectContext,
  }
  if (workspaceRoute.kind === "missing") {
    const id = workspaceRoute.requestedWorkspaceId
    const missing = { kind: "ready" as const, props: { ...props, missingIdentity: { kind: "workspace" as const, id } } }
    // Its folder was moved, removed or replaced: the project is not gone. Whoever opened it, and a start
    // whose saved session names it, reads why instead of landing in another project.
    const withoutFolder = (folderProblem: "folder_unavailable" | "folder_replaced") =>
      ({ ...missing, folderGone: true as const, props: { ...props, missingIdentity: { kind: "workspace" as const, id, folderProblem } } })
    const folderProblem = workspaces.find(workspace => workspace.id === id)?.folderProblem
    if (folderProblem) return withoutFolder(folderProblem)
    const linked = Boolean(params.get("workspaceId")?.trim())
    if (!linked && workspaceRoute.requestedWorkspaceId !== input.shownWorkspaceId || wasCodevalancheStudioWorkspaceRemoved(workspaceRoute.requestedWorkspaceId)) return missing
    const refusal = await read(projectRecord(workspaceRoute.requestedWorkspaceId)).then(() => null, (error: unknown) => error)
    checkActive()
    if (isProjectNotFound(refusal)) return { ...missing, projectNotFound: true }
    const refused = linked ? unavailableProjectFolder(refusal) : undefined
    return refused ? withoutFolder(refused) : missing
  }
  if (workspaceRoute.kind === "empty") return { kind: "ready", props }

  const resource = projectRecord(workspaceRoute.workspaceId)
  const transcriptHref = (id: string) => `${resource}/conversation?slice=1&conversationId=${encodeURIComponent(id)}&limit=80`
  // The registry has confirmed the workspace. Start the known or requested
  // conversation transcript in parallel with the manifest and conversation list;
  // the list still validates the conversation and decides whether it is used.
  const earlyConversationId = restoredConversationId ?? (conversationId === DRAFT_WORKSPACE_CONVERSATION_ID ? conversationId : undefined)
  // ReadAhead already started an explicit link. Observe that same request, without a second fetch.
  const speculativeConversationId = earlyConversationId ?? (params.get("workspaceId")?.trim() === workspaceRoute.workspaceId ? conversationId : undefined)
  const restoredTranscriptUrl = input.parallelReads && speculativeConversationId ? transcriptHref(speculativeConversationId) : undefined
  const restoredTranscript = restoredTranscriptUrl
    ? Promise.allSettled([read<TranscriptPayload>(restoredTranscriptUrl)])
    : undefined
  let deletionConfirmed: boolean | undefined
  void restoredTranscript?.then(([result]) => {
    deletionConfirmed = result.status === "rejected" && result.reason instanceof StudioReadFailure
      && isPermanentlyDeletedConversation(result.reason.status, result.reason.code)
  })
  let workspace: CodevalancheWorkspaceManifest
  let studioModelPreference: CodevalancheWorkspaceStudioModelPreference | null
  let allConversations: CodevalancheWorkspaceConversationSummary[]
  let listRevision: string | undefined
  try {
    const [manifest, conversations] = await Promise.all([
      read<BootstrapWorkspace>(resource),
      read<{ conversations: CodevalancheWorkspaceConversationSummary[] }>(`${resource}/conversations?archived=include`, headers => {
        listRevision = parseConversationListRevision(headers)
      }),
    ])
    workspace = manifest.workspace
    studioModelPreference = manifest.studioModelPreference
    allConversations = conversations.conversations
  } catch (error) {
    if (error instanceof StudioReadFailure && error.status === 404) return { kind: "ready", ...(isProjectNotFound(error) ? { projectNotFound: true } : {}), props: { ...props, missingIdentity: { kind: "workspace", id: workspaceRoute.workspaceId } } }
    throw nameFailedProject(error, workspaceRoute.workspaceId)
  }
  if (!workspace || !Array.isArray(allConversations)) throw new Error("studio_bootstrap_workspace_unavailable")

  const liveConversations = allConversations.filter((conversation) => !conversation.archived)
  const conversationRoute = resolveCodevalancheStudioConversationRoute({
    conversations: liveConversations,
    archivedConversations: allConversations.filter((conversation) => conversation.archived),
    requestedConversationId: conversationId,
  })
  if (conversationRoute.kind === "missing") {
    const missingIdentity = { kind: "conversation" as const, id: conversationRoute.requestedConversationId }
    const missing = { kind: "ready" as const, props: { ...props, missingIdentity } }
    if (!restoredTranscript || speculativeConversationId !== missingIdentity.id) return missing
    // The list can win the race. Recheck only this selection's refusal at the next retry.
    if (deletionConfirmed === undefined) return { ...missing, deletionConfirmed: () => deletionConfirmed === true }
    return deletionConfirmed ? { ...missing, permanentlyDeleted: true } : missing
  }

  const transcriptUrl = transcriptHref(conversationRoute.conversationId)
  let payload: TranscriptPayload
  try {
    if (restoredTranscript && transcriptUrl === restoredTranscriptUrl) {
      const [result] = await restoredTranscript
      if (result.status === "fulfilled") {
        payload = result.value
      } else if (earlyConversationId && isTransientStudioReadFailure(result.reason)) {
        // The project may have become ready since the early read. Bypass this load's rejected memo entry.
        payload = await read<TranscriptPayload>(transcriptUrl, undefined, request)
      } else {
        throw result.reason
      }
    } else {
      payload = await read<TranscriptPayload>(transcriptUrl)
    }
  } catch (error) {
    // A cached list can still contain a conversation the native reader has already retired.
    if (error instanceof StudioReadFailure && isPermanentlyDeletedConversation(error.status, error.code)) {
      return { kind: "ready", permanentlyDeleted: true, props: { ...props, missingIdentity: { kind: "conversation", id: conversationRoute.conversationId } } }
    }
    // The conversation API returns a JSON error for a missing entity.
    if (error instanceof StudioReadFailure && error.status === 404 && error.message !== "studio_read_response_invalid") {
      return { kind: "ready", props: { ...props, missingIdentity: { kind: "conversation", id: conversationRoute.conversationId } } }
    }
    throw nameFailedProject(error, workspaceRoute.workspaceId)
  }
  const { slice, page: slicePage } = payload
  if (!slice?.conversationReport || !Array.isArray(slice.agentLoopHistory)) throw new Error("studio_bootstrap_conversation_unavailable")
  checkActive()
  const draft = conversationRoute.kind === "draft"
  const entryTotal = slice.conversationReport.entryTotal ?? slicePage?.total
    ?? slice.conversationReport.entries.length + (slicePage?.olderRemaining ?? 0)
  const reportWindow = resolveWorkspaceConversationReportEntryWindow(entryTotal)
  const archived = conversationRoute.kind === "archived"
  const selectedConversation = allConversations.find((conversation) => conversation.id === conversationRoute.conversationId)
  const requestedPath = params.get("path") || undefined
  let startProvenance = null
  if (draft && hasCodevalancheStudioStartProvenance(workspace)) {
    try {
      startProvenance = buildCodevalancheStudioStartProvenance({
        intake: buildWorkspacePromptTemplateProjectIntake({ workspace, prompt: workspace.brief }),
        intent: workspace.brief || "",
      })
    } catch {
      // The same optional read model as SSR: never invent missing evidence.
    }
  }

  props.selected = {
    workspace,
    tree: [],
    treeTruncated: false,
    filesRequestUrl: `${resource}/studio-files${requestedPath ? `?path=${encodeURIComponent(requestedPath)}` : ""}`,
    selectedPath: null,
    selectedPathRequested: Boolean(requestedPath?.trim()),
    selectedFileContent: null,
    selectedFileUnsupported: null,
    panelsRequestUrl: `${resource}/studio-panels`,
    previewSession: null,
    conversationReport: draft ? {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      templateId: workspace.templateId,
      readinessStatus: "warn",
      entries: [],
      // The API owns presets. Importing its server transcript builder here
      // would pull filesystem authorities into the static client graph.
      promptPresets: slice.conversationReport.promptPresets,
      generatedAt: (input.now ?? (() => new Date().toISOString()))(),
    } : {
      ...slice.conversationReport,
      // Slices put their bound in page and report null/false here. The initial
      // shell payload keeps the same eighty-entry metadata as the SSR page;
      // entryTotal still exposes every older entry to the existing history UI.
      entryTotal,
      entryLimit: reportWindow.entryLimit,
      entriesTruncated: reportWindow.truncated,
    },
    conversationSummaries: archived && selectedConversation ? [...liveConversations, selectedConversation] : liveConversations,
    selectedConversationId: draft ? DRAFT_WORKSPACE_CONVERSATION_ID : conversationRoute.conversationId,
    selectedConversationArchived: archived,
    agentLoopHistory: slice.agentLoopHistory,
    latestReviewCompare: null,
    latestWorkspaceSnapshotId: null,
    latestReviewRunId: null,
    workspaceDurability: null,
    intakeReport: null,
    projectHasConversations: allConversations.length > 0,
    startProvenance,
    activityLedgerReport: null,
    activityLedgerEnabled: true,
    studioModelPreference,
    previewInspectorEnabled: true,
  }
  const conversationList = listRevision ? { workspaceId: workspaceRoute.workspaceId, revision: listRevision, conversations: allConversations } : undefined
  return { kind: "ready", props, ...(conversationList ? { conversationList } : {}) }
}

function nameFailedProject(error: unknown, workspaceId: string): unknown {
  if (error instanceof StudioReadFailure) error.workspaceId = workspaceId
  return error
}

/** The project is registered, but its folder was moved, removed or replaced by another one. */
function unavailableProjectFolder(error: unknown) {
  if (!(error instanceof StudioReadFailure) || error.status !== 409) return undefined
  return (["folder_unavailable", "folder_replaced"] as const).find(code => error.code === code || error.message === code)
}

/** The server knows its projects and this one is not among them; a read that failed, or a route not yet up, says nothing. The project's own route sends the sentence without the code. */
function isProjectNotFound(error: unknown): boolean {
  return error instanceof StudioReadFailure && error.status === 404 && [error.code, error.message].some(answer => answer === "workspace_not_found" || answer === "Workspace not found.")
}
