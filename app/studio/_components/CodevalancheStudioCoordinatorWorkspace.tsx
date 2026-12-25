"use client"
import { followCodevalancheStudioRequestAnchor } from "./codevalancheStudioRequestAnchor.ts"
import { isCodevalancheCoordinatorDecisionRef, openCodevalancheCoordinatorDecision } from "./codevalancheStudioCoordinatorDecisionOpen.ts"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { CodevalancheStudioCoordinatorContext, type CodevalancheStudioCoordinatorSurface } from "./codevalancheStudioCoordinatorContext.tsx"
import type { ProjectsAttentionDiscovery } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import { CodevalancheStudioProjectsNavigationContext, type CodevalancheProjectsThreadNavigation } from "./codevalancheStudioProjectsNavigation.tsx"
import { useCodevalancheStudioProjectsAttention } from "./useCodevalancheStudioProjectsAttention.ts"
import { useCodevalancheStudioProjectsViews } from "./useCodevalancheStudioProjectsViews.ts"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CodevalancheStudioProjectSettingsWindow } from "./project-settings/CodevalancheStudioProjectSettingsWindow"
import type { ProjectSettingsTab } from "./project-settings/codevalancheStudioProjectSettingsWindowModel.ts"
import { useCodevalancheStudioProjectsNotifications } from "./useCodevalancheStudioProjectsNotifications.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { CodevalancheStudioTeamProvider } from "./codevalancheStudioTeamContext.tsx"
import { CodevalancheStudioAgentWindowCoordinatorProvider } from "./CodevalancheStudioAgentWindowCoordinator.tsx"

const nothing = () => {}
export type CodevalancheStudioCoordinatorWorkspaceProps = {
  onComposerModelChange?(model: { workspaceId: string; providerId: string | null; label: string }): void
  workspaceId: string; conversationId: string | null; discovery?: ProjectsAttentionDiscovery
  onOpenFile(path: string): void; children: ReactNode
  coordinatorMode?: boolean; workspaceName?: string; coordinatorSummary?: ProjectsCoordinatorSummary
  workspaceRootDir?: string | null
  onViewChanges?(): void
  onOpenProjectThread?(conversationId: string, requestEventRef?: string): boolean
  /** The project's listed conversations, for their names in the project panel. */
  conversations?: readonly { id: string; title: string }[]
  onOpenProjectPanel?(): void
}
/**
 * A coordinator conversation gets the coordinator surface around it; another conversation of a project with a
 * coordinator (an agent's window) gets only its task list, for the task card and its steps; any other renders as it is.
 */
export function CodevalancheStudioCoordinatorFrame(input: CodevalancheStudioCoordinatorWorkspaceProps & { projectCoordinatorConversationId?: string | null }) {
  if (input.coordinatorMode && input.conversationId) return <CodevalancheStudioCoordinatorWorkspace {...input} conversationId={input.conversationId} />
  if (input.projectCoordinatorConversationId && input.conversationId && input.conversationId !== input.projectCoordinatorConversationId) {
    return <CodevalancheStudioAgentWindowCoordinatorProvider workspaceId={input.workspaceId} workspaceName={input.workspaceName}
      coordinatorConversationId={input.projectCoordinatorConversationId}>{input.children}</CodevalancheStudioAgentWindowCoordinatorProvider>
  }
  return input.children
}
export function CodevalancheStudioCoordinatorWorkspace(input: CodevalancheStudioCoordinatorWorkspaceProps & { conversationId: string }) {
  const router = useRouter(), [error, setError] = useState(false)
  const [anchor, setAnchor] = useState<{ conversationId: string; requestEventRef: string } | null>(null)
  const [modelPickerRequest, setModelPickerRequest] = useState<{ conversationId: string; id: number } | null>(null), modelPickerSequence = useRef(0)
  // The coordinator chat's Settings open the one Project settings window (its Coordinator tab), as the left bar's menu does.
  const [settingsTab, setSettingsTab] = useState<ProjectSettingsTab | null>(null)
  // Persistent coordinators can keep their instructions without a legacy goal.
  // The native endpoint decides whether this known conversation owns a scope.
  const discovery = useCodevalancheStudioProjectsAttention({ workspaceId: input.workspaceId, conversationId: input.conversationId,
    provided: input.discovery, probeEnabled: true, onMaterialized: nothing })
  const { snapshot, refresh } = useCodevalancheStudioProjectsViews(discovery, discovery ? "overview" : null)
  const overview = snapshot?.phase === "ready" ? snapshot.overview : null
  const summary = overview?.summary ?? input.coordinatorSummary ?? null
  // Windows notifications for the project: only what waits for you, and all done (SPEC-SINCRONIZARE S10).
  useCodevalancheStudioProjectsNotifications({ workspaceId: input.workspaceId, workspaceName: input.workspaceName, coordinatorConversationId: input.conversationId, overview })
  const [composerModel, setComposerModel] = useState<{ providerId: string | null; label: string } | null>(null)
  useEffect(() => {
    if (composerModel) input.onComposerModelChange?.({ workspaceId: input.workspaceId, ...composerModel })
  }, [input.workspaceId, composerModel?.providerId, composerModel?.label, input.onComposerModelChange])
  useEffect(() => { setAnchor(null) }, [input.workspaceId, input.conversationId])
  // The parent passes fresh callbacks every render; handlers read the latest ones so the context value can stay stable.
  const latest = useRef(input); latest.current = input
  // An agent's thread opens as the conversation itself; a request in the coordinator's own chat scrolls to its card.
  const openThread = useCallback((conversationId: string, requestEventRef?: string) => {
    if (!conversationId) return false
    const current = latest.current
    // What is answered in the Activity list opens there; one that is not there any more is said to have closed.
    if (isCodevalancheCoordinatorDecisionRef(requestEventRef)) {
      const opened = openCodevalancheCoordinatorDecision(current.workspaceId, requestEventRef)
      setAnchor(opened ? null : { conversationId: current.conversationId, requestEventRef })
      return opened
    }
    if (conversationId === current.conversationId) { setAnchor(requestEventRef ? { conversationId, requestEventRef } : null); return }
    if (current.onOpenProjectThread?.(conversationId, requestEventRef)) {
      setAnchor(requestEventRef ? { conversationId, requestEventRef } : null)
      return
    }
    router.push(buildStudioConversationHref(current.workspaceId, conversationId))
  }, [router])
  const requestModelPicker = useCallback((conversationId: string) => {
    setModelPickerRequest({ conversationId, id: ++modelPickerSequence.current }); openThread(conversationId)
  }, [openThread])
  const modelPickerOpened = useCallback((id: number) => setModelPickerRequest(current => current?.id === id ? null : current), [])
  // One scroll and focus per request: the anchor is consumed when its card is found, and given up after 5 s.
  useEffect(() => {
    if (!anchor) return
    return followCodevalancheStudioRequestAnchor({ workspaceId: input.workspaceId, conversationId: anchor.conversationId, requestEventRef: anchor.requestEventRef,
      onDone: () => setAnchor(current => current === anchor ? null : current) })
  }, [anchor, input.workspaceId, input.conversationId])
  const onSettings = useCallback((tab: "general" | "memory" | "usage") => {
    setError(false); setSettingsTab(tab === "general" ? "coordinator" : tab)
  }, [])
  const onOpenFile = useCallback((path: string) => latest.current.onOpenFile(path), [])
  const onViewChanges = useCallback(() => latest.current.onViewChanges?.(), [])
  const onOpenPanel = useCallback(() => latest.current.onOpenProjectPanel?.(), [])
  const hasViewChanges = !!input.onViewChanges
  const navigate = useCallback((target: CodevalancheProjectsThreadNavigation) => {
    if (target.workspaceId !== latest.current.workspaceId) return false
    openThread(target.conversationId, target.requestEventRef); return true
  }, [openThread])
  const surfaceError = error || snapshot?.phase === "error" || snapshot?.phase === "denied", loading = !!discovery && !overview && !surfaceError
  const staleSinceMs = snapshot?.refreshFailed ? snapshot.readAtMs ?? null : null
  const value = useMemo<CodevalancheStudioCoordinatorSurface>(() => ({ workspaceId: input.workspaceId, workspaceName: input.workspaceName ?? "", workspaceRootDir: input.workspaceRootDir ?? null,
    conversationId: input.conversationId, summary, overview, discovery,
    composerModel, setComposerModel,
    refresh, openThread, modelPickerRequest, requestModelPicker, modelPickerOpened,
    onSettings, onOpenFile, onViewChanges: hasViewChanges ? onViewChanges : undefined, error: surfaceError, loading, staleSinceMs }),
  [input.workspaceId, input.workspaceName, input.workspaceRootDir, input.conversationId, summary, overview, discovery, composerModel,
    refresh, openThread, modelPickerRequest, requestModelPicker,
    modelPickerOpened, onSettings, onOpenFile, hasViewChanges, onViewChanges, surfaceError, loading, staleSinceMs])
  return <CodevalancheStudioCoordinatorContext.Provider value={value}>
    <CodevalancheStudioProjectsNavigationContext.Provider value={navigate}><CodevalancheStudioTeamProvider conversations={input.conversations}
      onOpenPanel={input.onOpenProjectPanel ? onOpenPanel : undefined}>{input.children}</CodevalancheStudioTeamProvider></CodevalancheStudioProjectsNavigationContext.Provider>
    {settingsTab ? <CodevalancheStudioPanelBoundary name="project-settings" resetKey={settingsTab}><CodevalancheStudioProjectSettingsWindow open onOpenChange={open => { if (!open) setSettingsTab(null) }} initialTab={settingsTab}
      workspace={{ id: input.workspaceId, name: input.workspaceName ?? "", rootDir: input.workspaceRootDir ?? null, coordinatorSummary: summary }}
      onChangeCoordinatorModel={() => { setSettingsTab(null); requestModelPicker(input.conversationId) }} /></CodevalancheStudioPanelBoundary> : null}
  </CodevalancheStudioCoordinatorContext.Provider>
}
