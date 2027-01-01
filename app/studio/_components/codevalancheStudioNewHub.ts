import type { ImportedProjectIdentity } from "../../../lib/generated/contracts/github-import.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { seedCodevalancheStudioFirstRunComposerDraft } from "./codevalancheStudioFirstRunPromptSeed.ts"
import { writeCodevalancheStudioProjectFolders } from "./codevalancheStudioProjectFolders.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { createCodevalancheStudioConversation } from "./codevalancheStudioCreateConversation.ts"
import { writeCodevalancheStudioProjectSetup, type CodevalancheStudioProjectSetup } from "./codevalancheStudioProjectKind.ts"
import { writeCodevalancheStudioProjectIcon, type CodevalancheStudioProjectIcon } from "./codevalancheStudioProjectIcons.ts"
import { flushStudioDurableRendererPreferences } from "./containers/studioDurableUiStateClient.ts"
import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage.ts"
import { CODEVALANCHE_ROUTE_NO_LIMIT } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * "New" on Missions (Maintainer, 3 Nov 2026): one step makes a project with its own
 * Coordonator, the way a hub starts. The words under "what do you want to work
 * on" are the Coordonator's first goal and are sent on arrival; leaving them
 * empty opens the project's start page instead.
 */
type CodevalancheStudioNewHubContext =
  | { kind: "none" }
  | { kind: "folder"; path: string }
  | { kind: "repository"; source: string; destinationParent: string; pickerProof: string }

export type CodevalancheStudioNewHubRequest = {
  name: string
  goal: string
  icon: CodevalancheStudioProjectIcon | null
  context: CodevalancheStudioNewHubContext
  resume?: CodevalancheStudioNewHubResume
  startRequestId?: string
  reconcileOnly?: boolean
  /**
   * The New project window (owner, 9 Nov 2026). Absent means today's Missions
   * window: always a Coordinator. `false` makes a project without one, which
   * opens a new conversation instead and ignores the goal.
   */
  coordinator?: boolean
  /** What the project makes. It decides the tools it starts with. */
  setup?: CodevalancheStudioProjectSetup
  /** A first message left unsent in the conversation that opens. A goal, which is sent, takes its place. */
  draft?: string
  /** A tool that will open beside the conversation: its work is kept by a saved conversation, never by the draft one. */
  opensTool?: boolean
  /** The window's other folders, after the primary one the project lives in. */
  extraFolderPaths?: readonly string[]
}

export type CodevalancheStudioNewHubResume = { workspaceId: string; name: string; conversationId?: string; renamePending?: boolean }
export function createCodevalancheStudioNewHubRequestId() { return `csr_${globalThis.crypto.randomUUID()}` }
export function isCodevalancheStudioNewHubNameValid(name: string) {
  const length = Array.from(name.trim()).length
  return length > 0 && length <= 120
}

export type CodevalancheStudioNewHubPorts = {
  fetch: typeof fetch
  openCoordinator(workspaceId: string, signal?: AbortSignal): Promise<string>
  subject: StudioComposerDraftStorageSubject | undefined
  writeIcon?: typeof writeCodevalancheStudioProjectIcon
  seed?: typeof seedCodevalancheStudioFirstRunComposerDraft
  saveFolders?: typeof writeCodevalancheStudioProjectFolders
  requestId?(): string
  signal?: AbortSignal
  deadlineMs?: number
}

export class CodevalancheStudioNewHubError extends Error {
  readonly step: "project" | "coordinator" | "goal" | "folders" | "name" | "rename" | "icon" | "unconfirmed"
  readonly detail?: string
  readonly resume?: CodevalancheStudioNewHubResume
  constructor(step: CodevalancheStudioNewHubError["step"], detail?: string, resume?: CodevalancheStudioNewHubResume) {
    super(`new_hub_${step}_failed`)
    this.name = "CodevalancheStudioNewHubError"
    this.step = step
    this.detail = detail
    this.resume = resume
  }
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const WORKSPACE_BODY = { templateId: "general_code_project", fidelityMode: "close", primarySource: "src_prompt", brief: "" } as const

async function readWorkspace(response: Response) {
  const payload: unknown = await response.json().catch(() => ({}))
  const workspace = record(payload) && record(payload.workspace) ? payload.workspace : null
  if (!response.ok || (record(payload) && payload.ok === false)) {
    throw new CodevalancheStudioNewHubError("project", record(payload) && typeof payload.error === "string" ? payload.error : undefined)
  }
  if (typeof workspace?.id !== "string") throw new CodevalancheStudioNewHubError("unconfirmed")
  return { id: workspace.id, name: typeof workspace.name === "string" ? workspace.name : "" }
}

async function createProject(request: CodevalancheStudioNewHubRequest, ports: CodevalancheStudioNewHubPorts) {
  const name = request.name.trim()
  const json = { "Content-Type": "application/json" }
  if (request.reconcileOnly) {
    try {
      if (!request.startRequestId) throw new CodevalancheStudioError("missing_attempt_identity")
      const response = await ports.fetch(`${codevalancheRoutePath("/api/codevalanche/workspaces")}?${new URLSearchParams({ startRequestId: request.startRequestId })}`, { cache: "no-store" })
      const data: unknown = await response.json()
      if (!response.ok || !record(data) || data.ok !== true || data.startRequestId !== request.startRequestId || data.status !== "ready"
        || !record(data.workspace) || typeof data.workspace.id !== "string" || typeof data.workspace.name !== "string") throw new CodevalancheStudioError("unconfirmed")
      return { id: data.workspace.id, name: data.workspace.name }
    } catch { throw new CodevalancheStudioNewHubError("unconfirmed") }
  }
  if (request.context.kind === "repository") {
    const created = await readWorkspace(await ports.fetch(codevalancheRoutePath("/api/codevalanche/workspaces/import-github"), {
      ...CODEVALANCHE_ROUTE_NO_LIMIT,
      method: "POST", headers: { ...json, "x-codevalanche-desktop-workspace-picker-proof": request.context.pickerProof },
      body: JSON.stringify({ source: request.context.source, destinationParent: request.context.destinationParent,
        startRequestId: request.startRequestId ?? ports.requestId?.() ?? createCodevalancheStudioNewHubRequestId() }),
    })) satisfies ImportedProjectIdentity
    return created
  }
  return await readWorkspace(await ports.fetch(codevalancheRoutePath("/api/codevalanche/workspaces"), {
    method: "POST", headers: json,
    body: JSON.stringify({ ...WORKSPACE_BODY, name, startRequestId: request.startRequestId ?? ports.requestId?.() ?? createCodevalancheStudioNewHubRequestId(),
      ...(request.context.kind === "folder" ? { rootDir: request.context.path } : {}) }),
  }))
}

export async function createCodevalancheStudioHub(request: CodevalancheStudioNewHubRequest, ports: CodevalancheStudioNewHubPorts) {
  if (!request.resume && !isCodevalancheStudioNewHubNameValid(request.name)) throw new CodevalancheStudioNewHubError("name")
  const lifetime = new AbortController()
  let resume = request.resume
  const cancel = () => lifetime.abort()
  ports.signal?.addEventListener("abort", cancel, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const startDeadline = () => { timer ??= setTimeout(cancel, ports.deadlineMs ?? 30_000) }
  // A clone takes as long as the repository is large; the engine ends one that stopped moving.
  if (request.context.kind !== "repository" || request.resume || request.reconcileOnly) startDeadline()
  let onAbort: () => void = () => {}
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new CodevalancheStudioNewHubError("unconfirmed", undefined, resume))
    lifetime.signal.addEventListener("abort", onAbort, { once: true })
  })
  if (ports.signal?.aborted) cancel()
  const scoped: CodevalancheStudioNewHubPorts = { ...ports, fetch: async (url, init) => {
    lifetime.signal.throwIfAborted()
    let response: Response
    try { response = await ports.fetch(url, { ...init, signal: lifetime.signal }) }
    catch (cause) {
      if (init?.method === "POST") throw new CodevalancheStudioNewHubError("unconfirmed", undefined, resume)
      throw cause
    }
    lifetime.signal.throwIfAborted()
    return response
  } }
  try {
    return await Promise.race([stopped, completeHub(request, scoped, lifetime.signal, value => { resume = value; startDeadline() })])
  } finally {
    clearTimeout(timer)
    ports.signal?.removeEventListener("abort", cancel)
    lifetime.signal.removeEventListener("abort", onAbort)
  }
}

/** How long a new project waits for its kind to be saved. */
const KIND_SAVE_WAIT_MS = 3_000

async function completeHub(request: CodevalancheStudioNewHubRequest, ports: CodevalancheStudioNewHubPorts,
  signal: AbortSignal, checkpoint: (resume: CodevalancheStudioNewHubResume) => void) {
  signal.throwIfAborted()
  let created = request.resume ? { id: request.resume.workspaceId, name: request.resume.name } : await createProject(request, ports)
  signal.throwIfAborted()
  const workspaceId = created.id
  checkpoint({ workspaceId, name: created.name, ...(request.resume?.conversationId ? { conversationId: request.resume.conversationId } : {}) })
  if ((request.context.kind === "repository" || request.resume?.renamePending) && request.name.trim() !== created.name) {
    try {
      const renamed = await readWorkspace(await ports.fetch(codevalancheRoutePath("/api/codevalanche/workspaces/:param", workspaceId),
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: request.name.trim() }) }))
      if (renamed.id !== workspaceId) throw new CodevalancheStudioError("workspace_identity_mismatch")
      created = renamed
    } catch {
      throw new CodevalancheStudioNewHubError("rename", undefined, { workspaceId, name: created.name, renamePending: true })
    }
  }
  signal.throwIfAborted()
  checkpoint({ workspaceId, name: created.name, ...(request.resume?.conversationId ? { conversationId: request.resume.conversationId } : {}) })
  if (request.icon && (ports.writeIcon ?? writeCodevalancheStudioProjectIcon)(workspaceId, request.icon) === false)
    throw new CodevalancheStudioNewHubError("icon", undefined, { workspaceId, name: created.name, conversationId: request.resume?.conversationId })
  // The dialog can disappear just as the process is killed. Finish the kind
  // write now, before returning the new project with only a WebView cache.
  if (request.setup && writeCodevalancheStudioProjectSetup(workspaceId, request.setup)) {
    let timer: ReturnType<typeof setTimeout> | undefined
    // A save that takes longer is noted beside the cache: the project does not wait for it.
    await Promise.race([flushStudioDurableRendererPreferences(), new Promise((resolve) => { timer = setTimeout(resolve, KIND_SAVE_WAIT_MS) })])
    clearTimeout(timer)
    signal.throwIfAborted()
  }
  const leaveDraft = (conversationId: string) => {
    if (request.draft?.trim() && ports.subject)
      (ports.seed ?? seedCodevalancheStudioFirstRunComposerDraft)({ subject: ports.subject, workspaceId, conversationId, prompt: request.draft })
  }
  // The other folders belong to the project: every conversation that chose none gets them, the Coordinator's too.
  const folders = [...new Set((request.extraFolderPaths ?? []).map(folder => folder.trim()).filter(Boolean))]
  if (folders.length && !(ports.saveFolders ?? writeCodevalancheStudioProjectFolders)(workspaceId, folders))
    throw new CodevalancheStudioNewHubError("folders", undefined, { workspaceId, name: created.name, conversationId: request.resume?.conversationId })
  if (request.coordinator === false) {
    // A project without a Coordinator opens the way "Open folder" does: a new conversation.
    // When the saved one cannot be made, the project still opens, and the tool waits in its bar.
    const saved = request.opensTool ? await createCodevalancheStudioConversation(ports.fetch, workspaceId, created.name).catch(() => null) : null
    signal.throwIfAborted()
    const conversationId = saved ?? DRAFT_WORKSPACE_CONVERSATION_ID
    leaveDraft(conversationId)
    return { workspaceId, conversationId, goalSent: false, coordinator: false, name: created.name, href: buildStudioConversationHref(workspaceId, conversationId) }
  }
  let conversationId: string
  try { conversationId = request.resume?.conversationId ?? await ports.openCoordinator(workspaceId, signal) }
  catch { throw new CodevalancheStudioNewHubError("coordinator", undefined, { workspaceId, name: created.name }) }
  signal.throwIfAborted()
  checkpoint({ workspaceId, name: created.name, conversationId })
  const goal = request.goal
  const goalSent = goal.trim().length > 0 && !!ports.subject
    && (ports.seed ?? seedCodevalancheStudioFirstRunComposerDraft)({ subject: ports.subject, workspaceId, conversationId, prompt: goal, sendOnOpen: true }).ok
  if (goal.trim() && !goalSent) throw new CodevalancheStudioNewHubError("goal", undefined,
    { workspaceId, conversationId, name: created.name })
  if (!goalSent) leaveDraft(conversationId)
  return { workspaceId, conversationId, goalSent, coordinator: true, name: created.name, href: buildStudioConversationHref(workspaceId, conversationId) }
}


/**
 * A mission in a project that already exists (ui-1141). "New" on Missions,
 * pressed inside "Sample Travel - West", used to make a second project on the
 * same folder ("Travel West") and put the Coordinator there. Started from a
 * project, the mission now goes to THAT project's Coordinator, by its id:
 * nothing is created but the Coordinator, if the project has none yet.
 */
export async function startCodevalancheStudioMissionInProject(project: { workspaceId: string; name: string }, goal: string,
  ports: Pick<CodevalancheStudioNewHubPorts, "openCoordinator" | "subject" | "seed" | "signal">) {
  let conversationId: string
  try { conversationId = await ports.openCoordinator(project.workspaceId, ports.signal) }
  catch { throw new CodevalancheStudioNewHubError("coordinator") }
  ports.signal?.throwIfAborted()
  const goalSent = goal.trim().length > 0 && !!ports.subject
    && (ports.seed ?? seedCodevalancheStudioFirstRunComposerDraft)({ subject: ports.subject, workspaceId: project.workspaceId, conversationId, prompt: goal, sendOnOpen: true }).ok
  if (goal.trim() && !goalSent) throw new CodevalancheStudioNewHubError("goal", undefined, { workspaceId: project.workspaceId, conversationId, name: project.name })
  return { workspaceId: project.workspaceId, conversationId, goalSent, name: project.name, href: buildStudioConversationHref(project.workspaceId, conversationId) }
}
