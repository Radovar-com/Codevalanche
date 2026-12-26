"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useMemo, useSyncExternalStore } from "react"
import { listCodevalancheDesktopPickerGroupModelDescriptors } from "@/lib/ai/codevalancheProviderModelDescriptors"
import { classifyCodevalancheModelSelection } from "@/lib/ai/codevalancheProviderContracts"
import { formatCarbonPickerModelName } from "./codevalancheStudioModelPickerCarbonModel"
import { readCodevalancheDesktopModelsAuthoritySnapshot, subscribeCodevalancheDesktopModelsAuthoritySnapshot, type CodevalancheDesktopModelsAuthoritySnapshot } from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"
import type { CodevalancheGitBranchReadModel } from "@/lib/codevalanche/workspace/git/gitStatusWorktrees.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheComposerExecutionContext } from "@/lib/codevalanche/workspace/workspaceExecutionContext.ts"
import { subscribeToCodevalancheSessionScope } from "@/lib/codevalanche/session/codevalancheSessionStore.ts"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead.ts"
import { ensureStudioEngineWorkspaceBranches, type StudioWorkspaceBranchesDisplay, type StudioWorkspaceBranchLabels } from "./codevalancheStudioEngineState.ts"
import { isCodevalancheAppOwnFolder } from "./codevalancheStudioAppOwnFolder"
import { isSameCheckout, shortBranchName } from "./codevalancheStudioEnvironmentPickerModel"
import { codevalancheWorkspaceBranchGeneration, subscribeCodevalancheWorkspaceBranchRead } from "./codevalancheStudioWorkspaceBranchEvent"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const MODEL_LABELS = new Map(
  listCodevalancheDesktopPickerGroupModelDescriptors().map((model) => [model.qualifiedId, model.displayName]),
)
const MODEL_ID_LABEL_ALIASES: Readonly<Record<string, string>> = {
  "claude:claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude:claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude:claude-opus-5-6": "Claude Opus 5.6",
  "claude:claude-opus-5-5": "Claude Opus 5.5",
  "claude:claude-haiku-5-5": "Claude Haiku 5.5",
}

/** Labels never promote an opaque stored identity into visible model copy. */
export function codevalancheConversationModelLabel(modelId: string, connectionId?: string | null,
  snapshot: CodevalancheDesktopModelsAuthoritySnapshot | null = readCodevalancheDesktopModelsAuthoritySnapshot()): string {
  return knownModelLabel(modelId, connectionId, snapshot) ?? studioT("studio.projects.overview.modelUnknown")
}

/** N32: the model a provider named itself, often without the provider in front: its known name, else the name it gave. */
export function codevalancheConfirmedModelLabel(confirmed: string, requested: string | null | undefined): string {
  const named = classifyCodevalancheModelSelection(confirmed), asked = classifyCodevalancheModelSelection(requested ?? "")
  if (named.kind !== "unqualified" || !named.raw) return codevalancheConversationModelLabel(confirmed)
  return (asked.kind === "qualified" ? knownModelLabel(`${requested!.trim().split(":", 1)[0]}:${named.raw}`, null, readCodevalancheDesktopModelsAuthoritySnapshot()) : null) ?? named.raw
}

function knownModelLabel(modelId: string, connectionId: string | null | undefined, snapshot: CodevalancheDesktopModelsAuthoritySnapshot | null): string | null {
  const requested = classifyCodevalancheModelSelection(modelId)
  const matchesId = (id: string) => {
    if (id === modelId) return true
    const candidate = classifyCodevalancheModelSelection(id)
    return requested.kind === "qualified" && candidate.kind === "qualified" && requested.qualifiedId === candidate.qualifiedId
  }
  // Native preferences store the configured UUID. The same account's catalog
  // still uses its legacy ID. Only the current inventory can bridge the two.
  const entry = connectionId && requested.kind === "qualified"
    ? snapshot?.presentation?.configuredConnectionInventory?.entries.find(row =>
      row.connectionId === connectionId && row.driverId === requested.driverId
      && (row.kind === "native_account" || row.kind === "managed_account"))
    : undefined
  // An agent program names its models in its own inventory entry.
  const agentLabel = connectionId && requested.kind === "qualified"
    ? agentConnection(snapshot, connectionId)?.modelReferences.find(ref => matchesId(ref.modelId))?.label?.trim() : undefined
  if (agentLabel) return agentLabel
  const legacyId = entry?.legacyConnectionId && entry.managedConfiguration?.enabledForNewRuns !== false
    && entry.modelReferences.some(ref => ref.choice?.connectionId === connectionId && ref.source !== "unavailable" && matchesId(ref.modelId)
      && !entry.modelPresentation?.hiddenModelIds.includes(ref.modelId))
    ? entry.legacyConnectionId : null
  const matchesConnection = (id: string | undefined, ready: boolean) =>
    !connectionId || id === connectionId || (ready && legacyId !== null && id === legacyId)
  const observed = [...(snapshot?.presentation?.models ?? []), ...(snapshot?.presentation?.catalogModels ?? [])]
    .filter(model => {
      if (model.storedOnly || model.isStaticPlaceholder || !matchesId(model.id)) return false
      const ready = model.providerStatus === "ready"
      return matchesConnection(model.modelChoice?.connectionId, ready)
        || model.connections?.some(account => matchesConnection(account.connectionId, ready))
    })
    .map(model => model.label.trim()).filter(Boolean)
  const labels = new Set(observed.length ? observed : (snapshot?.liveModels ?? [])
    .filter(model => matchesId(model.id) && matchesConnection(model.connectionId, true))
    .map(model => model.label.trim()).filter(Boolean))
  if (labels.size === 1) {
    const label = labels.values().next().value!
    return legacyId ? formatCarbonPickerModelName(label) : label
  }
  const pickerModelId = modelId.startsWith("claude:")
    ? `anthropic:${modelId.slice("claude:".length)}`
    : modelId.startsWith("anthropic-cli:") ? `anthropic:${modelId.slice("anthropic-cli:".length)}`
    : modelId.startsWith("codex:") ? `openai:${modelId.slice("codex:".length)}` : modelId
  return MODEL_LABELS.get(modelId) ?? MODEL_LABELS.get(pickerModelId) ?? MODEL_ID_LABEL_ALIASES[modelId] ?? null
}

function agentConnection(snapshot: CodevalancheDesktopModelsAuthoritySnapshot | null, connectionId: string | null | undefined) {
  return connectionId ? snapshot?.presentation?.configuredConnectionInventory?.entries.find(row =>
    row.connectionId === connectionId && row.kind === "external_agent") : undefined
}

/** The agent program behind a conversation's connection (`dedicated:antigravity`), for its own mark. */
export function codevalancheConversationAgentId(connectionId: string | null | undefined,
  snapshot: CodevalancheDesktopModelsAuthoritySnapshot | null = readCodevalancheDesktopModelsAuthoritySnapshot()): string | null {
  return agentConnection(snapshot, connectionId)?.externalAgent?.agentId ?? null
}

const noModelsSnapshot = () => null
/** The row and its hover consume the composer's existing scoped publication; no extra discovery. */
export function useCodevalancheConversationModelLabel(modelId: string | null | undefined, connectionId?: string | null): string | null {
  const snapshot = useSyncExternalStore(subscribeCodevalancheDesktopModelsAuthoritySnapshot, readCodevalancheDesktopModelsAuthoritySnapshot, noModelsSnapshot)
  return modelId ? codevalancheConversationModelLabel(modelId, connectionId, snapshot) : null
}

export function useCodevalancheConversationAgentId(connectionId: string | null | undefined): string | null {
  return useSyncExternalStore(subscribeCodevalancheDesktopModelsAuthoritySnapshot,
    () => codevalancheConversationAgentId(connectionId), noModelsSnapshot)
}

const WORKSPACE_BRANCH_CACHE_TTL_MS = 30_000
const noBranches = () => null
const noSubscription = () => () => {}
const unavailableBranches = { view: null, cacheable: false }

async function requestWorkspaceBranches(workspaceId: string, rootDir: string, signal: AbortSignal) {
  const response = await requestCodevalancheRoute(
    `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)}?view=branches`,
    { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, signal },
  )
  if (response.status === 409) {
    const refusal = await response.json().catch(() => null) as { code?: unknown } | null
    return { view: null, cacheable: refusal?.code === "repository_not_initialized" }
  }
  if (!response.ok) return unavailableBranches
  const payload = await response.json() as { ok?: unknown; branches?: CodevalancheGitBranchReadModel | null }
  if (payload?.ok !== true || !Array.isArray(payload.branches?.worktrees)) return unavailableBranches
  const worktrees = payload.branches.worktrees.map(tree => ({ ...tree, branch: shortBranchName(tree.branch) }))
  const current = worktrees.find(worktree => isSameCheckout(worktree.path, rootDir))?.branch ?? null
  // The manual checkout picker needs the same answer and local names for a new branch.
  const branches = (payload.branches.branches ?? []).map(({ shortName }) => ({ shortName }))
  return { view: { current, worktrees, branches }, cacheable: true }
}

/**
 * One read of the project's checkouts, shared by the hover card and every card
 * of the project, kept 30 s. A folder that is not a Git repository is an
 * answer, not a failure: it is kept for the TTL like a branch name.
 */
function createWorkspaceBranches(workspaceId: string, rootDir: string, sessionScope: string, display: StudioWorkspaceBranchesDisplay) {
  const isCurrentSession = () => notificationSessionScope() === sessionScope
  const listeners = new Set<() => void>()
  let releaseBranchRead: (() => void) | null = null
  let expiresAt = 0
  let readGeneration = -1
  let inFlight: { controller: AbortController; request: Promise<StudioWorkspaceBranchLabels | null> } | null = null

  function read() {
    if (!isCurrentSession()) return Promise.resolve(null)
    const generation = codevalancheWorkspaceBranchGeneration(workspaceId)
    if (readGeneration === generation) {
      if (inFlight) return inFlight.request
      if (expiresAt > Date.now()) return Promise.resolve(display.view)
    }
    inFlight?.controller.abort()
    readGeneration = generation
    const controller = new AbortController()
    const deadline = Date.now() + WORKSPACE_BRANCH_CACHE_TTL_MS
    const request = requestWorkspaceBranches(workspaceId, rootDir, controller.signal).catch(() => unavailableBranches).then(result => {
      if (controller.signal.aborted || generation !== codevalancheWorkspaceBranchGeneration(workspaceId) || !isCurrentSession()) return null
      expiresAt = result.cacheable ? deadline : 0
      display.view = result.view
      for (const listener of [...listeners]) listener()
      return result.view
    }).finally(() => { if (inFlight?.controller === controller) inFlight = null })
    inFlight = { controller, request }
    return request
  }

  function stopObserving() { releaseBranchRead?.(); releaseBranchRead = null }

  return {
    read,
    getSnapshot: () => isCurrentSession() ? display.view : null,
    subscribe(onChange: () => void) {
      const listener = () => onChange()
      listeners.add(listener)
      releaseBranchRead ??= subscribeCodevalancheWorkspaceBranchRead(workspaceId, () => { void read() })
      void read()
      return () => { listeners.delete(listener); if (!listeners.size) stopObserving() }
    },
    dispose() { stopObserving(); inFlight?.controller.abort(); listeners.clear(); display.view = null },
  }
}

export function getCodevalancheStudioWorkspaceBranches(workspaceId: string, rootDir: string) {
  return ensureStudioEngineWorkspaceBranches(workspaceId, rootDir, (sessionScope, display) => createWorkspaceBranches(workspaceId, rootDir, sessionScope, display))
}

export function useStudioWorkspaceBranches(workspaceId: string, rootDir: string, enabled: boolean) {
  const scope = useSyncExternalStore(enabled ? subscribeToCodevalancheSessionScope : noSubscription, notificationSessionScope, noBranches)
  const entry = useMemo(() => enabled && scope ? getCodevalancheStudioWorkspaceBranches(workspaceId, rootDir) : null,
    [enabled, scope, workspaceId, rootDir])
  const answer = useSyncExternalStore(entry?.subscribe ?? noSubscription, entry?.getSnapshot ?? noBranches, noBranches)
  return { answer, entry }
}

/**
 * The branch a card works on: the worktree its composer chose when it chose
 * one, otherwise the project's own checkout. Nothing is invented: a folder
 * without Git, the app's own folder, or an answer that has not come yet, shows no branch.
 */
export function useCodevalancheStudioSidebarBranch(input: {
  workspace: Pick<CodevalancheWorkspaceSummary, "id" | "rootDir" | "gitInitialized"> | null
  environment?: CodevalancheComposerExecutionContext["environment"] | null
}): string | null {
  const workspaceId = input.workspace?.id ?? "", rootDir = input.workspace?.rootDir ?? ""
  const enabled = !!input.workspace?.gitInitialized && !!rootDir && !isCodevalancheAppOwnFolder(rootDir)
  const environment = input.environment ?? null
  const chosenBranch = environment?.kind === "new-worktree" ? environment.branch : null
  const worktreePath = environment?.kind === "existing-worktree" ? environment.path : null
  const { answer } = useStudioWorkspaceBranches(workspaceId, rootDir, enabled && !chosenBranch)
  if (chosenBranch) return chosenBranch
  if (!answer) return null
  if (worktreePath) return answer.worktrees.find((worktree) => isSameCheckout(worktree.path, worktreePath))?.branch ?? null
  return answer.current
}
