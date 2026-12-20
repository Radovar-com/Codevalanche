"use client"
import { createCodevalancheStudioWorkspaceOnce } from "./codevalancheStudioWorkspaceCreateOnce.ts"
import { useEffect, useRef, useState, type SetStateAction } from "react"
import { normalizeCodevalancheAdditionalFolderPaths, type CodevalancheComposerEnvironmentSelection, type CodevalancheComposerExecutionContext } from "@/lib/codevalanche/workspace/workspaceExecutionContext"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheStudioFailure, readCodevalancheStudioFailureReason } from "./codevalancheStudioFailureMessage"
import { pickCodevalancheDesktopWorkspaceFolderFromGlobal, readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { formatComposerWorkspaceNameFromPath } from "./codevalancheStudioChatPanelShared"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheStudioProjectSwitch } from "./codevalancheStudioProjectSwitchStatus"
import { carryCodevalancheStudioNewTaskDraft } from "./codevalancheStudioNewTaskDraftCarry"
import { readCodevalancheStudioProjectFolders, withCodevalancheStudioProjectFolders } from "./codevalancheStudioProjectFolders.ts"

/** Owns a chosen draft folder and its eventual project creation. */
export function useCodevalancheComposerProjectContext(
  input: CodevalancheStudioChatPanelProps & {
    composerExecutionContext?: CodevalancheComposerExecutionContext
    onChangeComposerExecutionContext?: (context: CodevalancheComposerExecutionContext) => void
  },
  router: { push: (href: string) => void },
) {
  const [isCreatingContextWorkspace, setIsCreatingContextWorkspace] = useState(false)
  /** A folder the user chose but has not yet run anything in. */
  const [pendingFolderSelection, setPendingFolderSelection] = useState<{ scope: string; path: string } | null>(null)
  const workspaceId = input.selectedWorkspace?.id ?? null
  const conversationId = input.conversationId
  const scope = JSON.stringify([workspaceId, conversationId])
  const pendingFolderPath = pendingFolderSelection?.scope === scope ? pendingFolderSelection.path : null
  const latestInputRef = useRef(input)
  latestInputRef.current = input
  const latestScopeRef = useRef(scope)
  latestScopeRef.current = scope
  function setPendingFolderPath(value: SetStateAction<string | null>) {
    if (scope !== latestScopeRef.current) return
    setPendingFolderSelection((previous) => {
      const current = previous?.scope === scope ? previous.path : null
      const path = typeof value === "function" ? value(current) : value
      return path === null ? null : { scope, path }
    })
  }
  function restoredContext(source: typeof input): CodevalancheComposerExecutionContext {
    // A conversation that chose no folders of its own gets the project's (the New project window, 9 Nov 2026).
    const own = withCodevalancheStudioProjectFolders(source.composerExecutionContext, readCodevalancheStudioProjectFolders(source.selectedWorkspace?.id))
    return {
      additionalFolderPaths: normalizeCodevalancheAdditionalFolderPaths(own?.additionalFolderPaths ?? [], source.selectedWorkspace?.rootDir),
      environment: own?.environment ?? null,
    }
  }
  const [contextState, setContextState] = useState(() => restoredContext(input))
  const contextRef = useRef({ scope, context: contextState })
  const dirtyScopeRef = useRef<string | null>(null)
  const draftContext = contextRef.current.scope === scope ? contextState : restoredContext(input)
  // Consent belongs to this draft and this exact destination. Keep the saved choice intact
  // until the regular send takes the draft, even if the user switches projects or reloads.
  const [localChoice, setLocalChoice] = useState<string | null>(null)
  const root = input.selectedWorkspace?.rootDir
  const destination = root && draftContext.environment ? JSON.stringify([scope, root, draftContext]) : null
  useEffect(() => { setLocalChoice(null) }, [destination])
  const composerExecutionContext = destination && localChoice === destination ? { ...draftContext, environment: null } : draftContext
  function confirmProjectFolder() {
    if (destination && scope === latestScopeRef.current) setLocalChoice(destination)
  }
  const additionalFolderPaths = [...composerExecutionContext.additionalFolderPaths]
  const environmentSelection = composerExecutionContext.environment
  useEffect(() => {
    dirtyScopeRef.current = null
    const context = restoredContext(latestInputRef.current)
    contextRef.current = { scope: latestScopeRef.current, context }
    setContextState(context)
    setPendingFolderPath(null)
  }, [workspaceId, conversationId])
  useEffect(() => {
    if (dirtyScopeRef.current === latestScopeRef.current) return
    const context = restoredContext(latestInputRef.current)
    contextRef.current = { scope: latestScopeRef.current, context }
    setContextState(context)
  }, [input.composerExecutionContext])
  function stageContext(update: (previous: CodevalancheComposerExecutionContext) => CodevalancheComposerExecutionContext) {
    if (scope !== latestScopeRef.current) return
    const previous = contextRef.current.scope === scope ? contextRef.current.context : restoredContext(latestInputRef.current)
    const context = update(previous)
    dirtyScopeRef.current = scope
    contextRef.current = { scope, context }
    setContextState(context)
    latestInputRef.current.onChangeComposerExecutionContext?.(context)
  }
  function setAdditionalFolderPaths(value: SetStateAction<string[]>) {
    stageContext((previous) => ({ ...previous, additionalFolderPaths: typeof value === "function" ? value([...previous.additionalFolderPaths]) : value }))
  }
  function setEnvironmentSelection(value: SetStateAction<CodevalancheComposerEnvironmentSelection | null>) {
    stageContext((previous) => ({ ...previous, environment: typeof value === "function" ? value(previous.environment) : value }))
  }
  const [contextWorkspaceError, setContextWorkspaceError] = useState<string | null>(null)
  // Lot G — G1 (UI-14): the project the person chose while the route moves there. Progress,
  // not an error: it is shown as a status, and only until that project is selected.
  const [projectSwitch, setProjectSwitch] = useState<CodevalancheStudioProjectSwitch | null>(null)

  /**
   * Adopting a folder the user picked from the browse list. Same server call as
   * "Open folder", minus the native dialog: the path is already known, so
   * asking the OS to confirm it a second time would be ceremony.
   */
  /**
   * PICKING A FOLDER DOES NOT CREATE A PROJECT.
   *
   * It used to: every folder chosen in the picker was POSTed straight to
   * /api/codevalanche/workspaces, so browsing left a trail of projects in the
   * sidebar for directories the user only glanced at and never ran anything in.
   * The choice is now held on the draft and materialized on the first submit —
   * which is the only moment the user has actually committed to the folder.
   */
  function handleAdoptFolder(folderPath: string) {
    if (scope !== latestScopeRef.current) return
    setContextWorkspaceError(null)
    setProjectSwitch(null) // Lot G — G1 (UI-14): another choice replaces a switch still on screen
    if (input.selectedWorkspace?.rootDir || pendingFolderPath) {
      setAdditionalFolderPaths((paths) => normalizeCodevalancheAdditionalFolderPaths([...paths, folderPath], input.selectedWorkspace?.rootDir || pendingFolderPath))
    } else setPendingFolderPath(folderPath)
  }

  async function handleCreateContextWorkspace(
    mode: "scratch" | "existing-folder",
    explicitFolderPath?: string,
  ): Promise<string | null> {
    if (isCreatingContextWorkspace) return null
    const selectionScope = scope
    setIsCreatingContextWorkspace(true)
    setContextWorkspaceError(null)
    setProjectSwitch(null) // Lot G — G1 (UI-14): another choice replaces a switch still on screen
    try {
      const desktopMode = readCodevalancheDesktopModeFromGlobal()
      const folderResult = mode !== "existing-folder"
        ? { ok: true as const, canceled: false as const, path: null }
        : explicitFolderPath
          // Already chosen from the browse list, which only ever offers paths
          // the server was willing to disclose.
          ? { ok: true as const, canceled: false as const, path: explicitFolderPath }
          : desktopMode.enabled
            ? await pickCodevalancheDesktopWorkspaceFolderFromGlobal()
            : {
                ok: false as const,
                canceled: false as const,
                path: null,
                error: studioT("studio.core.existingFolderSelectionIsAvailableInTheDesktopApp"),
              }
      if (selectionScope !== latestScopeRef.current) return null
      if (folderResult.canceled) return null
      if (!folderResult.ok) {
        // Lot G — G1 (UI-14): the folder picker's own sentence when it gives one (the web build
        // says to use the desktop app), else the reader's words; never a throw whose
        // English the catch below would show instead of its own.
        setContextWorkspaceError(folderResult.error || studioT("studio.controls.project.createFolderFailed"))
        return null
      }
      if (mode === "existing-folder" && !explicitFolderPath && folderResult.path) {
        handleAdoptFolder(folderResult.path)
        return null
      }
      const workspaceName = folderResult.path
        ? formatComposerWorkspaceNameFromPath(folderResult.path)
        : studioT("studio.core.newProject") // Lot G — G1 (UI-14)
      const response = await createCodevalancheStudioWorkspaceOnce({
        name: workspaceName,
        templateId: "general_code_project",
        fidelityMode: "close",
        primarySource: "src_prompt",
        brief: "",
        ...(folderResult.path ? { rootDir: folderResult.path } : {}),
      })
      const payload = await response.json().catch(() => ({})) as {
        workspace?: { id?: string }
        error?: string
      }
      if (!response.ok || !payload.workspace?.id) {
        // Lot G — G1 (UI-14 part 2): the reader's sentence, then the server's reason when it gave one.
        setContextWorkspaceError(formatCodevalancheStudioFailure("studio.controls.project.createFailed", readCodevalancheStudioFailureReason(payload.error)))
        return null
      }
      router.push(`/studio?workspaceId=${encodeURIComponent(payload.workspace.id)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
      return payload.workspace.id
    } catch (error) {
      // 28 Nov 2026 (Ș3): an engine that did not answer in time is said as such.
      setContextWorkspaceError(studioT((error as { code?: unknown } | null)?.code === "native_request_timeout"
        ? "studio.failure.appBusy" : "studio.controls.project.createFailed")) // Lot G — G1 (UI-14)
      return null
    } finally {
      setIsCreatingContextWorkspace(false)
    }
  }

  function selectDraftConversationWorkspace(
    workspaceId: string,
    options?: { readonly additionalFolderPaths?: readonly string[]; readonly carryEmptyFolders?: boolean },
  ) {
    if (!workspaceId || workspaceId === input.selectedWorkspace?.id) return
    // Lot G — G1 (UI-14): a status while the route moves, never the red error line.
    setContextWorkspaceError(null)
    setProjectSwitch({ workspaceId, name: input.workspaces.find((workspace) => workspace.id === workspaceId)?.name || null })
    // RETIRED HERE: a bare route push. The draft is stored per project and the
    // composer remounts per project, so the words the person had just typed
    // vanished from the box on this switch. They are moved into the target's
    // New task slot first (see codevalancheStudioNewTaskDraftCarry.ts). The
    // LATEST input is read, not this render's: the sidebar's pointer listener
    // keeps an older copy of this function whose prompt is out of date.
    const latest = latestInputRef.current
    const currentContext = contextRef.current.scope === latestScopeRef.current ? contextRef.current.context : restoredContext(latest)
    carryCodevalancheStudioNewTaskDraft({
      subject: latest.composerDraftStorageSubject,
      sourceWorkspaceId: latest.selectedWorkspace?.id,
      targetWorkspaceId: workspaceId,
      conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
      body: latest.agentPrompt,
      references: latest.composerReferences,
      executionContext: {
        additionalFolderPaths: options?.additionalFolderPaths ?? currentContext.additionalFolderPaths,
        // Never carry a Git worktree/checkout from Project A into Project B or Tasks.
        environment: null,
      },
      carryEmptyFolders: options?.carryEmptyFolders,
      pendingAttachmentCount: latest.pendingAttachments.length,
    })
    router.push(`/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
  }

  return {
    isCreatingContextWorkspace, setIsCreatingContextWorkspace,
    pendingFolderPath, setPendingFolderPath,
    additionalFolderPaths, setAdditionalFolderPaths, environmentSelection, setEnvironmentSelection, composerExecutionContext, confirmProjectFolder,
    removeAdditionalFolder: (folderPath: string) => setAdditionalFolderPaths((paths) => paths.filter((path) => path !== folderPath)),
    contextWorkspaceError, setContextWorkspaceError,
    projectSwitch, setProjectSwitch,
    handleAdoptFolder, handleCreateContextWorkspace, selectDraftConversationWorkspace,
  }
}
