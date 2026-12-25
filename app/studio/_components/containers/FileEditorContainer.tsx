"use client"

import { LoadingState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"

import { startTransition, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react"
import { registerAgentHandoffDirtyEditor } from "../agentHandoffDirtyEditors"
import type { Dispatch, FormEvent } from "react"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"

import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  buildConflictCopyPath,
  digestCodevalancheStudioFileContentSha256,
  getDefaultNewFilePath,
  isDefaultNewFilePath,
  normalizeCodevalancheStudioEditorLineEndings,
  preserveCodevalancheStudioFileLineEndings,
  suggestDuplicatedFilePath,
  type FileOperationKind,
  type FileTemplateId,
} from "@/app/studio/_components/CodevalancheStudioCodeWorkspace.helpers"
import { mergeThreeWayText } from "@/app/studio/_state/threeWayTextMerge"
import type { CodeWorkspaceInput } from "@/app/studio/_components/CodevalancheStudioCodeWorkspace"
import { buildCodevalancheStudioFileRoute } from "@/app/studio/_components/codevalancheStudioFileRoute"
import {
  createInitialStudioState,
  selectStudioFileEditorState,
  studioReducer,
  type StudioAction,
  type StudioFileEditorState,
} from "@/app/studio/_state/studioReducer"
import { isUnsureStudioFileDraft } from "@/app/studio/_state/studioFileEditorSlice"
import type {
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspaceTreeEntry,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import {
  useCodevalancheStudioDiscardChangesConfirmation,
  type CodevalancheStudioDiscardChangesConfirmation,
} from "./useCodevalancheStudioDiscardChangesConfirmation"
import {
  useCodevalancheStudioSearchReplaceController,
  type CodevalancheStudioSearchReplaceController,
} from "./useCodevalancheStudioSearchReplaceController"
import { useCodevalancheStudioFileWatcher } from "./useCodevalancheStudioFileWatcher"
import {
  createCodevalancheStudioEditorDrafts,
  scheduleEditorDraft,
  watchEditorNavigation,
  type CodevalancheStudioEditorDraftId,
} from "./fileEditorDraftStore"
import { fileActionError, presentFileActionFailure, presentFileEditorFailure, tabsAfterClosing } from "./fileEditorFailures"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
import { scopeCodevalancheAgentCopyUrl } from "../codevalancheStudioAgentCopyScope.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheWorkspaceFileOperationRequests, codevalancheWorkspaceFilesRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const CodeWorkspace = dynamic<CodeWorkspaceInput>(
  () => import("@/app/studio/_components/CodevalancheStudioCodeWorkspace").then((mod) => mod.CodeWorkspace),
  {
    ssr: false,
    loading: () => (
      <LoadingState label={studioT("studio.files.loadingWorkspace")} className="h-full min-h-0 px-4 py-4" />
    ),
  },
)

export type FileEditorControllerInput = {
  selectedWorkspace: CodevalancheWorkspaceManifest | null
  /**
   * The conversation the editor is open beside.
   *
   * Every navigation below carries it. Without it,
   * resolveCodevalancheStudioConversationRoute() reads the missing id as "pick
   * one for me" and drops the user into the default/first conversation —
   * saving, creating, duplicating or deleting a file silently changed which
   * thread was on screen.
   */
  conversationId: string | null
  selectedPath: string | null
  selectedFileContent: string | null
  /**
   * Whose file is on screen: the project folder's, or the one in an agent's
   * own copy. `conversationId` is the conversation the files were asked for,
   * `shown` the one whose copy answered (null: the project folder).
   */
  agentCopy?: { conversationId: string | null; shown: string | null }
  selectedFileUnsupported: { kind: "binary" | "not_utf8" | "too_large"; sizeBytes: number } | null
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
}

export type FileEditorController = {
  state: StudioFileEditorState
  dispatch: Dispatch<StudioAction>
  activeCodeSelectedPath: string | null
  selectedFileUnsupported: { kind: "binary" | "not_utf8" | "too_large"; sizeBytes: number } | null
  isDirty: boolean
  onSelectPath: (path: string) => Promise<void>
  /** The Files pane's tab ×: the file on screen asks about unsaved edits first, then its neighbour is shown. */
  onCloseTab: (path: string) => Promise<void>
  onSaveFile: () => Promise<void>
  onResolveConflict: (
    action: "reload_theirs" | "keep_ours" | "merge" | "save_copy",
  ) => Promise<void>
  onCreateFile: (event: FormEvent<HTMLFormElement>) => Promise<boolean>
  onRunFileOperation: (operation: FileOperationKind) => Promise<boolean>
  onDeleteSelectedFile: () => Promise<boolean>
  confirmDiscardChanges: () => Promise<boolean>
  discardConfirmation: CodevalancheStudioDiscardChangesConfirmation
  searchReplace: CodevalancheStudioSearchReplaceController
}

export type FileEditorContainerProps = {
  workspaceId: string
  workspaceName?: string
  workspaceRoot?: string
  tree: CodevalancheWorkspaceTreeEntry[]
  treeTruncated?: boolean
  selectedPath: string | null
  fileLoading?: boolean
  controller: FileEditorController
}

export function useFileEditorController(input: FileEditorControllerInput): FileEditorController {
  const router = useRouter()
  const agentCopy = input.agentCopy?.shown ?? null
  const copyConversationId = input.agentCopy?.conversationId ?? null
  const [studioState, dispatch] = useReducer(
    studioReducer,
    {
      previewSession: null,
      selectedFileContent: input.selectedFileContent,
      selectedPath: input.selectedPath,
      selectedWorkspaceId: input.selectedWorkspace?.id ?? null,
      selectedAgentCopy: agentCopy,
      defaultNewFilePath: getDefaultNewFilePath("route_page"),
    },
    createInitialStudioState,
  )
  const state = selectStudioFileEditorState(studioState)
  const latestEditorStateRef = useRef(state)
  latestEditorStateRef.current = state
  const selectedWorkspace = input.selectedWorkspace
  const selectedPath = input.selectedPath
  const serverReadSeqRef = useRef(0)
  const serverReadRef = useRef<AbortController | null>(null)
  const selectedFileRef = useRef({ workspaceId: selectedWorkspace?.id ?? null, agentCopy, path: selectedPath })
  if (selectedFileRef.current.workspaceId !== (selectedWorkspace?.id ?? null) || selectedFileRef.current.path !== selectedPath
    || selectedFileRef.current.agentCopy !== agentCopy) {
    selectedFileRef.current = { workspaceId: selectedWorkspace?.id ?? null, agentCopy, path: selectedPath }
  }
  const [drafts] = useState(createCodevalancheStudioEditorDrafts)
  useEffect(() => drafts.observe(), [drafts])
  // The text of an offered draft nobody has settled yet.
  const unsureDraftRef = useRef<string | null>(null)
  const mountedRef = useRef(true)
  const pendingDraftWriteRef = useRef<{ cancel: () => void; flush: () => void } | null>(null)
  const pendingSaveCopyRef = useRef<(() => boolean) | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  function captureSelectedFileRequest() {
    const selection = selectedFileRef.current
    return () => mountedRef.current && selectedFileRef.current === selection &&
      selection.workspaceId === (selectedWorkspace?.id ?? null) && selection.path === selectedPath
      && selection.agentCopy === agentCopy
  }

  /** A change to the file on screen; one read from a copy says so, and never lands in the project folder. */
  function fileWriteUrl(path: string) {
    const url = scopeCodevalancheAgentCopyUrl(path)
    return agentCopy === null ? url : `${url}${url.includes("?") ? "&" : "?"}agentCopyShown=1`
  }

  function clearSettledDraft(id: CodevalancheStudioEditorDraftId) {
    if (!drafts.clear(window.localStorage, id)) {
      dispatch({ type: "fileEditor/setDraftPersistenceStatus", status: "failed" })
      return false
    }
    unsureDraftRef.current = null
    return true
  }

  function discardSelectedFileBuffer() {
    pendingDraftWriteRef.current?.cancel()
    if (selectedWorkspace && selectedPath && typeof window !== "undefined") {
      if (!clearSettledDraft({ workspaceId: selectedWorkspace.id, agentCopy, path: selectedPath })) return false
    }
    // The disk as last read, which is newer than the text the file was opened with.
    const editor = latestEditorStateRef.current
    dispatch({ type: "fileEditor/resetForSelectedFile", content: editor.conflict?.theirs ?? editor.baselineCodeContent })
    return true
  }
  function preserveNewerEditorBuffer(completedAction: string) {
    if (latestEditorStateRef.current.codeContent === state.codeContent) return false
    input.setError(studioT("studio.files.navigationPaused", { action: completedAction }))
    startTransition(() => router.refresh())
    return true
  }

  /**
   * Every route this controller pushes, in one place, so none of them can
   * forget the conversation again. Only called where `selectedWorkspace` is
   * already proven non-null by the surrounding guard.
   */
  const fileRoute = (route: { path: string | null }) =>
    buildCodevalancheStudioFileRoute({
      workspaceId: selectedWorkspace?.id ?? "",
      conversationId: input.conversationId,
      path: route.path,
      tab: "code",
    })

  const unsupportedKind = input.selectedFileUnsupported?.kind ?? null
  const activeCodeSelectedPath =
    selectedPath && state.openCodeFileTabs.includes(selectedPath) ? selectedPath : null
  const isDirty = Boolean(selectedWorkspace && selectedPath && (
    normalizeCodevalancheStudioEditorLineEndings(state.codeContent)
      !== normalizeCodevalancheStudioEditorLineEndings(state.baselineCodeContent)
  ))
  useLayoutEffect(() => {
    if (!selectedWorkspace) return
    return registerAgentHandoffDirtyEditor(selectedWorkspace.id, () => isDirty)
  }, [selectedWorkspace?.id, isDirty])
  const discardConfirmation = useCodevalancheStudioDiscardChangesConfirmation(isDirty)
  // A dirty buffer is the one thing a workspace-wide replacement may never
  // touch, so the surface that could overwrite it is told about it explicitly.
  const searchReplace = useCodevalancheStudioSearchReplaceController({
    workspaceId: selectedWorkspace?.id ?? null,
    dirtyPaths: isDirty && selectedPath ? [selectedPath] : [],
    onSelectPath: (path) => handleSelectPath(path),
    onWorkspaceFilesChanged: async () => {
      // Clean buffers pick up the replacement; a dirty buffer is preserved as
      // a typed conflict by the same reconcile machine external edits use.
      await reconcileFromServer()
      startTransition(() => { dispatchCodevalancheStudioWorkspaceFilesChanged(); router.refresh() })
    },
  })

  useEffect(() => {
    dispatch({ type: "fileEditor/setSaving", isSaving: false })
    dispatch({ type: "fileEditor/setCreating", isCreating: false })
    dispatch({ type: "fileEditor/setRunningFileOperation", isRunning: false })
  }, [selectedWorkspace?.id, agentCopy, selectedPath])

  // Only reconcile GETs belong to this selection. A save in progress owns
  // its request independently, even when it triggered a refresh.
  useLayoutEffect(() => () => {
    serverReadRef.current?.abort()
    serverReadRef.current = null
  }, [selectedWorkspace?.id, agentCopy, selectedPath, input.conversationId, input.selectedFileContent, unsupportedKind])

  useEffect(() => {
    if (!selectedPath) {
      // No file is open. "Nothing is selected" is not "the open file was
      // deleted": handing the reconcile machine a null body here recorded a
      // phantom external-delete conflict, and that conflict then blocked the
      // machine from adopting the first file the user opened — the editor kept
      // showing the previous buffer under the new file's name.
      dispatch({ type: "fileEditor/resetForSelectedFile", content: "" })
      return
    }
    if (unsupportedKind) {
      // Astra F2 (audit 25 Sep): the file the person is editing became binary
      // or too large on disk. Emptying the buffer here threw their unsaved text
      // away (and cleared the conflict); the watcher path already keeps it as a
      // typed `external_unsupported` conflict, so this path does the same.
      const editor = latestEditorStateRef.current
      const sameFile = editor.serverPath === selectedPath
        && editor.serverWorkspaceId === (selectedWorkspace?.id ?? null)
        && editor.serverAgentCopy === agentCopy
      const hasUnsavedText = sameFile && (
        normalizeCodevalancheStudioEditorLineEndings(editor.codeContent)
          !== normalizeCodevalancheStudioEditorLineEndings(editor.baselineCodeContent)
        || editor.conflict !== null
      )
      if (hasUnsavedText && input.selectedFileUnsupported) {
        serverReadSeqRef.current += 1
        dispatch({
          type: "fileEditor/reconcileServerUnsupported",
          workspaceId: selectedWorkspace?.id ?? null,
          agentCopy,
          path: selectedPath,
          kind: input.selectedFileUnsupported.kind,
          sizeBytes: input.selectedFileUnsupported.sizeBytes,
          seq: serverReadSeqRef.current,
        })
        return
      }
      // Binary/oversized files carry no editable buffer; keep them out of
      // the reconcile machine entirely (a null body here means "absent",
      // which an unsupported-but-present file is not).
      dispatch({ type: "fileEditor/resetForSelectedFile", content: "" })
      return
    }
    serverReadSeqRef.current += 1
    dispatch({
      type: "fileEditor/reconcileServerFile",
      workspaceId: selectedWorkspace?.id ?? null,
      agentCopy,
      path: selectedPath,
      content: selectedPath ? input.selectedFileContent : null,
      seq: serverReadSeqRef.current,
    })
  }, [input.selectedFileContent, selectedPath, selectedWorkspace?.id, agentCopy, unsupportedKind])

  useEffect(() => {
    dispatch({ type: "fileEditor/resetTabsForWorkspace", selectedPath })
  }, [selectedWorkspace?.id])

  useEffect(() => {
    if (!selectedPath) return
    dispatch({ type: "fileEditor/ensureOpenTab", path: selectedPath })
  }, [selectedPath])

  useEffect(() => {
    dispatch({
      type: "fileEditor/resetOperationTarget",
      targetPath: selectedPath ? suggestDuplicatedFilePath(selectedPath) : "",
    })
  }, [selectedPath])

  useCodevalancheStudioFileWatcher({
    workspaceId: selectedWorkspace?.id ?? null,
    path: unsupportedKind || state.conflict?.kind === "external_unsupported" ? null : selectedPath,
    agentCopy,
    baselineContent: state.baselineCodeContent,
    baselineIsAbsent: state.baselineIsAbsent,
    pendingSaveContent: state.pendingSaveContent,
    isSaving: state.isSavingFile,
    onExternalChange: reconcileFromServer,
    onFolderChange: () => dispatchCodevalancheStudioWorkspaceFilesChanged(selectedWorkspace?.id),
  })

  // Restore a durable draft for the selected file once per selection. The
  // reducer decides truthfully: clean restore when the file is unchanged,
  // typed conflict when it moved on, and a live dirty buffer always wins.
  useEffect(() => {
    unsureDraftRef.current = null
    if (!selectedWorkspace || !selectedPath || unsupportedKind) return
    if (typeof window === "undefined") return
    const found = drafts.find(window.localStorage, {
      workspaceId: selectedWorkspace.id,
      agentCopy,
      path: selectedPath,
    }, copyConversationId)
    if (!found || found.draft.content === found.draft.baseline) return
    const { draft, sure } = found
    // Nothing to choose: the file already holds that text.
    if (!sure && draft.content === input.selectedFileContent) return
    if (!sure) unsureDraftRef.current = draft.content
    dispatch({
      type: "fileEditor/restoreDraft",
      content: draft.content,
      baseline: draft.baseline,
      serverContent: input.selectedFileContent,
      unsure: !sure,
    })
  }, [selectedWorkspace?.id, agentCopy, selectedPath])

  // Persist the dirty buffer (debounced) and drop the draft when the buffer
  // TRANSITIONS dirty -> clean (save, discard, adopt). Never clear merely
  // because the buffer is clean right now: on mount that would delete the
  // stored draft before the restore effect gets to apply it.
  const wasDirtyRef = useRef(false)
  const dirtyTrackedFileRef = useRef<string | null>(null)
  // A file boundary or unmount must persist its last pending edit. Ordinary
  // content changes only restart the debounce in the effect below.
  useEffect(() => () => {
    pendingDraftWriteRef.current?.flush()
  }, [selectedWorkspace?.id, agentCopy, selectedPath, unsupportedKind])
  useEffect(() => {
    if (!selectedWorkspace || !selectedPath) {
      dirtyTrackedFileRef.current = null
      return
    }
    if (typeof window === "undefined") return
    const draftId = { workspaceId: selectedWorkspace.id, agentCopy, path: selectedPath }
    const trackedFile = JSON.stringify(draftId)
    if (dirtyTrackedFileRef.current !== trackedFile) {
      // A different file: its dirty history starts fresh, so a leftover
      // dirty flag from the previous file can't clear this file's draft.
      dirtyTrackedFileRef.current = trackedFile
      wasDirtyRef.current = false
    }
    if (!isDirty) {
      if (wasDirtyRef.current) {
        clearSettledDraft(draftId)
      }
      wasDirtyRef.current = false
      return
    }
    wasDirtyRef.current = true
    drafts.showing(state.codeContent)
    const unsure = isUnsureStudioFileDraft(state.conflict)
    const writeDraft = () => {
      const persisted = drafts.save(window.localStorage, draftId, {
        content: state.codeContent,
        baseline: state.baselineCodeContent,
        savedAt: new Date().toISOString(),
        unsure,
      })
      if (mountedRef.current) {
        dispatch({
          type: "fileEditor/setDraftPersistenceStatus",
          status: persisted ? "saved" : "failed",
        })
      }
    }
    const pending = scheduleEditorDraft(() => {
      // Still the draft as it was found: its own place keeps it.
      if (unsure && unsureDraftRef.current === state.codeContent) return
      writeDraft()
    })
    pendingDraftWriteRef.current = pending
    const stopWatching = drafts.watch(window.localStorage, draftId, () => {
      if (!pending.isPending()) writeDraft()
    })
    return () => {
      stopWatching()
      pending.cancel()
      if (pendingDraftWriteRef.current === pending) pendingDraftWriteRef.current = null
    }
  }, [
    state.codeContent,
    state.baselineCodeContent,
    state.baselineIsAbsent,
    state.conflict,
    isDirty,
    selectedWorkspace?.id,
    agentCopy,
    selectedPath,
    unsupportedKind,
  ])

  useEffect(() => {
    if (!isDirty) return
    return watchEditorNavigation(() => pendingDraftWriteRef.current?.flush())
  }, [isDirty])

  /**
   * Code file TABS: the old tab href and label exports stay removed. The
   * openCodeFileTabs state is what makes the editor refuse to show a file the
   * route has not actually opened, and what closes a file that was deleted
   * underneath it; since 14 Oct 2026 the Files pane also shows it as its
   * header's tabs (selected through `onSelectPath`, closed through `onCloseTab`).
   */
  async function handleSelectPath(path: string) {
    if (!selectedWorkspace) return
    const isCurrent = captureSelectedFileRequest()
    // Re-selecting the open file is a manual reload, so it discards too and
    // must be confirmed while dirty just like switching files.
    if (!(await discardConfirmation.confirmDiscardChanges())) return
    if (!isCurrent()) return
    // During a project switch, the mounted editor can still show a file after
    // its route has gone back to the conversation. Read the URL after the
    // confirmation so a click can reopen that file without reclaiming a
    // workspace or conversation the user has already left.
    const liveRoute = window.location.pathname === "/studio" ? new URLSearchParams(window.location.search) : null
    const liveWorkspaceId = liveRoute?.get("workspaceId")
    const liveConversationId = liveRoute?.get("conversationId")
    if (liveWorkspaceId && liveWorkspaceId !== selectedWorkspace.id) return
    if (liveConversationId && liveConversationId !== input.conversationId) return
    const liveFileNeedsRoute = liveRoute && (liveRoute.get("path") !== path || liveRoute.get("tab") !== "code")
    // The reducer preserves dirty buffers on unapproved route changes. Once
    // the user confirms discard, release that buffer before selecting another.
    if (!discardSelectedFileBuffer()) return

    dispatch({ type: "fileEditor/ensureOpenTab", path })
    if (path !== selectedPath || liveFileNeedsRoute) {
      router.push(fileRoute({ path }))
      return
    }

    await reconcileFromServer().catch((readError: unknown) => {
      if (isCurrent()) input.setError(presentFileEditorFailure(readError, studioT("studio.failure.fileRead")))
    })
  }

  async function handleCloseTab(path: string) {
    const isCurrent = captureSelectedFileRequest()
    if (!state.openCodeFileTabs.includes(path)) return
    const { remaining, neighbour } = tabsAfterClosing(state.openCodeFileTabs, path)
    if (path !== activeCodeSelectedPath) {
      dispatch({ type: "fileEditor/setOpenTabs", tabs: remaining })
      return
    }
    if (!(await discardConfirmation.confirmDiscardChanges())) return
    if (!isCurrent()) return
    if (!discardSelectedFileBuffer()) return
    dispatch({ type: "fileEditor/setOpenTabs", tabs: remaining })
    router.push(fileRoute({ path: neighbour }))
  }

  async function handleSaveFile() {
    await saveBufferToSelectedFile({
      rawContent: state.codeContent,
      eolBaseline: state.baselineCodeContent,
      casSource: state.baselineIsAbsent
        ? { kind: "absent" }
        : { kind: "content", content: state.baselineCodeContent },
    })
  }

  // Every editor save goes through here: EOL preservation against the disk
  // baseline, then a CAS-guarded PUT. A 409 re-enters the reconcile machine
  // as a typed conflict instead of surfacing a raw error.
  async function saveBufferToSelectedFile(save: {
    rawContent: string
    eolBaseline: string
    casSource: { kind: "content"; content: string } | { kind: "absent" }
  }) {
    if (!selectedWorkspace || !selectedPath) {
      return
    }
    const isCurrent = captureSelectedFileRequest()
    if (!isCurrent()) return

    const savedContent = preserveCodevalancheStudioFileLineEndings(
      save.rawContent,
      save.eolBaseline,
    )
    dispatch({ type: "fileEditor/beginSave", pendingContent: savedContent })
    input.setError(null)

    try {
      const expectedPreviousContentSha256 = save.casSource.kind === "absent"
        ? "absent"
        : await digestCodevalancheStudioFileContentSha256(save.casSource.content)
      const { path, method } = codevalancheWorkspaceFilesRequests.PUT(selectedWorkspace.id)
      const response = await requestCodevalancheRoute(fileWriteUrl(path), {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          path: selectedPath,
          content: savedContent,
          expectedPreviousContentSha256,
        }),
      })
      const payload = await response.json()
      if (!isCurrent()) return
      if (!response.ok) {
        if (response.status === 409 && payload?.code === "workspace_file_conflict") {
          await reconcileFromServer()
          return
        }
        throw fileActionError("save", payload, response.status)
      }

      dispatch({ type: "fileEditor/markSaved", content: savedContent, written: payload?.content })
      startTransition(() => { dispatchCodevalancheStudioWorkspaceFilesChanged(); router.refresh() })
    } catch (saveError) {
      if (!isCurrent()) return
      input.setError(presentFileActionFailure("save", saveError))
    } finally {
      if (isCurrent()) dispatch({ type: "fileEditor/setSaving", isSaving: false })
    }
  }

  async function handleResolveConflict(
    action: "reload_theirs" | "keep_ours" | "merge" | "save_copy",
  ) {
    const conflict = state.conflict
    if (!selectedWorkspace || !selectedPath || !conflict) return
    const isCurrent = captureSelectedFileRequest()
    if (!isCurrent()) return
    input.setError(null)

    if (action === "reload_theirs") {
      dispatch({ type: "fileEditor/resolveConflictReloadTheirs" })
      if (conflict.kind === "external_unsupported") {
        startTransition(() => router.refresh())
        return
      }
      if (conflict.theirs === null) {
        // The file is gone; accepting the deletion closes its tab.
        const nextTabs = state.openCodeFileTabs.filter((tabPath) => tabPath !== selectedPath)
        dispatch({ type: "fileEditor/setOpenTabs", tabs: nextTabs })
        router.replace(fileRoute({ path: nextTabs[0] ?? null }))
        return
      }
      startTransition(() => router.refresh())
      return
    }

    if (action === "keep_ours") {
      if (conflict.kind === "external_unsupported") {
        input.setError(studioT("studio.files.noLongerTextEditable"))
        return
      }
      dispatch({ type: "fileEditor/resolveConflictKeepOurs" })
      await saveBufferToSelectedFile({
        rawContent: state.codeContent,
        eolBaseline: conflict.theirs ?? state.baselineCodeContent,
        casSource: conflict.theirs === null
          ? { kind: "absent" }
          : { kind: "content", content: conflict.theirs },
      })
      return
    }

    if (action === "merge") {
      if (conflict.kind === "external_unsupported") {
        input.setError(studioT("studio.files.cannotMergeBinary"))
        return
      }
      if (conflict.theirs === null) {
        input.setError(studioT("studio.files.deletedExternally"))
        return
      }
      const result = mergeThreeWayText({
        base: conflict.base,
        ours: state.codeContent,
        theirs: conflict.theirs,
      })
      if (result.kind === "unmergeable") {
        input.setError(studioT("studio.files.tooLargeToMerge"))
        return
      }
      dispatch({ type: "fileEditor/resolveConflictMerge", merged: result.merged })
      if (result.kind === "conflicted") {
        input.setError(
          studioT("studio.count.mergedConflicts", { count: result.conflictCount }),
        )
      }
      return
    }

    // save_copy: keep ours in a sibling file, then adopt theirs (or accept
    // the deletion) and continue in the copy. The pending request owns this
    // file selection until it answers, even across a second click.
    if (pendingSaveCopyRef.current?.()) return
    const copyPath = buildConflictCopyPath(selectedPath, new Date())
    pendingSaveCopyRef.current = isCurrent
    dispatch({ type: "fileEditor/setRunningFileOperation", isRunning: true })
    try {
      const { path, method } = codevalancheWorkspaceFilesRequests.PUT(selectedWorkspace.id)
      const response = await requestCodevalancheRoute(fileWriteUrl(path), {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          path: copyPath,
          content: preserveCodevalancheStudioFileLineEndings(state.codeContent, state.baselineCodeContent),
          expectedPreviousContentSha256: "absent",
        }),
      })
      const payload = await response.json()
      if (!isCurrent()) return
      if (!response.ok) {
        throw fileActionError("saveCopy", payload, response.status)
      }
      if (preserveNewerEditorBuffer(studioT("studio.files.action.savedCopy", { path: copyPath }))) return
      dispatch({ type: "fileEditor/resolveConflictReloadTheirs" })
      dispatch({ type: "fileEditor/ensureOpenTab", path: copyPath })
      router.push(fileRoute({ path: copyPath }))
    } catch (copyError) {
      if (!isCurrent()) return
      input.setError(presentFileActionFailure("saveCopy", copyError))
    } finally {
      if (pendingSaveCopyRef.current === isCurrent) pendingSaveCopyRef.current = null
      if (isCurrent()) dispatch({ type: "fileEditor/setRunningFileOperation", isRunning: false })
    }
  }

  // Fetches the server's current view of the selected file and routes it
  // through the reconcile state machine (which raises a typed conflict for a
  // dirty buffer instead of overwriting it).
  async function reconcileFromServer() {
    if (!selectedWorkspace || !selectedPath) return
    const isSelected = captureSelectedFileRequest()
    if (!isSelected()) return
    serverReadRef.current?.abort()
    const controller = new AbortController()
    serverReadRef.current = controller
    const isCurrent = () => !controller.signal.aborted && isSelected()
    const seq = ++serverReadSeqRef.current
    const { path, method } = codevalancheWorkspaceFilesRequests.GET(selectedWorkspace.id)
    const response = await requestCodevalancheRoute(
      scopeCodevalancheAgentCopyUrl(`${path}?path=${encodeURIComponent(selectedPath)}`),
      { method, cache: "no-store", signal: controller.signal },
    ).catch((error: unknown) => {
      if (controller.signal.aborted) return null
      throw error
    })
    if (!response || !isCurrent() || seq !== serverReadSeqRef.current) return
    let content: string | null = null
    if (response.ok) {
      const payload = await response.json().catch(() => null)
      if (!isCurrent() || seq !== serverReadSeqRef.current) return
      if (typeof payload?.content !== "string") {
        input.setError(presentFileEditorFailure(payload, studioT("studio.failure.fileRead")))
        return
      }
      // Another folder answered: the Shell reads the files again and says which.
      if ((payload.agentCopy ?? null) !== agentCopy) {
        dispatchCodevalancheStudioWorkspaceFilesChanged(selectedWorkspace.id)
        return
      }
      content = payload.content
    } else if (response.status === 422) {
      const payload = await response.json().catch(() => null)
      if (!isCurrent() || seq !== serverReadSeqRef.current) return
      if (
        (payload?.kind !== "binary" && payload?.kind !== "not_utf8" && payload?.kind !== "too_large")
        || !Number.isFinite(payload?.sizeBytes)
      ) {
        input.setError(presentFileEditorFailure(payload, studioT("studio.failure.fileRead")))
        return
      }
      dispatch({
        type: "fileEditor/reconcileServerUnsupported",
        workspaceId: selectedWorkspace.id,
        agentCopy,
        path: selectedPath,
        kind: payload.kind,
        sizeBytes: payload.sizeBytes,
        seq,
      })
      return
    } else if (response.status !== 404) {
      const payload = await response.json().catch(() => null)
      if (!isCurrent() || seq !== serverReadSeqRef.current) return
      input.setError(presentFileEditorFailure(payload, studioT("studio.failure.fileRead")))
      return
    }
    dispatch({
      type: "fileEditor/reconcileServerFile",
      workspaceId: selectedWorkspace.id,
      agentCopy,
      path: selectedPath,
      content,
      seq,
    })
  }

  async function handleCreateFile(event: FormEvent<HTMLFormElement>): Promise<boolean> {
    event.preventDefault()
    const isCurrent = captureSelectedFileRequest()
    if (!selectedWorkspace) {
      input.setError(studioT("studio.files.projectFirst"))
      return false
    }

    const path = state.newFilePath.trim()
    if (!path) {
      input.setError(studioT("studio.files.newPathRequired"))
      return false
    }
    if (!(await discardConfirmation.confirmDiscardChanges())) return false
    if (!isCurrent()) return false

    dispatch({ type: "fileEditor/setCreating", isCreating: true })
    input.setError(null)

    try {
      const { path: routePath, method } = codevalancheWorkspaceFilesRequests.POST(selectedWorkspace.id)
      const response = await requestCodevalancheRoute(fileWriteUrl(routePath), {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          path,
          templateId: state.newFileTemplate,
          title: state.newFileTitle.trim() || undefined,
        }),
      })
      const payload = await response.json()
      if (!isCurrent()) return false
      if (!response.ok || !payload?.path) {
        throw fileActionError("create", payload, response.status)
      }
      dispatchCodevalancheStudioWorkspaceFilesChanged(selectedWorkspace.id)
      if (preserveNewerEditorBuffer(studioT("studio.files.action.created", { path: payload.path }))) return true

      if (!discardSelectedFileBuffer()) return true
      dispatch({ type: "fileEditor/setNewFileTitle", title: "" })
      router.push(fileRoute({ path: payload.path }))
      return true
    } catch (createFileError) {
      if (!isCurrent()) return false
      input.setError(presentFileActionFailure("create", createFileError))
      return false
    } finally {
      if (isCurrent()) dispatch({ type: "fileEditor/setCreating", isCreating: false })
    }
  }

  async function handleRunFileOperation(operation: FileOperationKind): Promise<boolean> {
    const isCurrent = captureSelectedFileRequest()
    if (!selectedWorkspace || !selectedPath) {
      input.setError(studioT("studio.files.selectFileForOperation"))
      return false
    }
    if (!(await discardConfirmation.confirmDiscardChanges())) return false
    if (!isCurrent()) return false

    const targetPath = state.fileOperationTargetPath.trim()
    if (!targetPath) {
      input.setError(studioT("studio.files.targetPathRequired"))
      return false
    }

    dispatch({ type: "fileEditor/setRunningFileOperation", isRunning: true })
    input.setError(null)

    try {
      const { path, method } = codevalancheWorkspaceFileOperationRequests.POST(selectedWorkspace.id)
      const response = await requestCodevalancheRoute(fileWriteUrl(path), {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation,
          path: selectedPath,
          targetPath,
        }),
      })
      const payload = await response.json()
      if (!isCurrent()) return false
      if (!response.ok || !payload?.path) {
        throw fileActionError(operation, payload, response.status)
      }
      if (preserveNewerEditorBuffer(studioT(operation === "rename" ? "studio.files.action.renamed" : "studio.files.action.duplicated", { from: selectedPath, to: payload.path }))) return true

      if (typeof payload.content === "string") {
        dispatch({ type: "fileEditor/resetForSelectedFile", content: payload.content })
      }
      dispatch({
        type: "fileEditor/setFileOperationTargetPath",
        path: suggestDuplicatedFilePath(payload.path),
      })
      // The renamed file's tab follows it: the old path holds nothing any more.
      if (operation === "rename") dispatch({ type: "fileEditor/setOpenTabs", tabs: state.openCodeFileTabs.filter(tabPath => tabPath !== selectedPath) })
      dispatchCodevalancheStudioWorkspaceFilesChanged(selectedWorkspace.id)
      router.push(fileRoute({ path: payload.path }))
      return true
    } catch (operationError) {
      if (!isCurrent()) return false
      const message = presentFileActionFailure(operation, operationError)
      input.setError(message)
      throw fileActionError(operation, operationError)
    } finally {
      if (isCurrent()) dispatch({ type: "fileEditor/setRunningFileOperation", isRunning: false })
    }
  }

  async function handleDeleteSelectedFile(): Promise<boolean> {
    const isCurrent = captureSelectedFileRequest()
    if (!selectedWorkspace || !selectedPath) {
      input.setError(studioT("studio.files.selectFileBeforeDelete"))
      return false
    }
    if (!(await discardConfirmation.confirmDiscardChanges())) return false
    if (!isCurrent()) return false
    if (state.deleteConfirmation !== selectedPath) {
      input.setError(studioT("studio.files.typePathBeforeDelete"))
      return false
    }

    dispatch({ type: "fileEditor/setRunningFileOperation", isRunning: true })
    input.setError(null)

    try {
      const { path, method } = codevalancheWorkspaceFileOperationRequests.POST(selectedWorkspace.id)
      const response = await requestCodevalancheRoute(fileWriteUrl(path), {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "delete",
          path: selectedPath,
        }),
      })
      const payload = await response.json()
      if (!isCurrent()) return false
      if (!response.ok) {
        throw fileActionError("delete", payload, response.status)
      }
      dispatchCodevalancheStudioWorkspaceFilesChanged(selectedWorkspace.id)
      if (preserveNewerEditorBuffer(studioT("studio.files.action.deleted", { path: selectedPath }))) return true

      // A tab left behind would open an empty buffer whose Save writes the file back.
      const { remaining, neighbour } = tabsAfterClosing(latestEditorStateRef.current.openCodeFileTabs, selectedPath)
      dispatch({ type: "fileEditor/resetForSelectedFile", content: "" })
      dispatch({ type: "fileEditor/setOpenTabs", tabs: remaining })
      router.push(fileRoute({ path: neighbour }))
      return true
    } catch (deleteError) {
      if (!isCurrent()) return false
      const message = presentFileActionFailure("delete", deleteError)
      input.setError(message)
      throw fileActionError("delete", deleteError)
    } finally {
      if (isCurrent()) dispatch({ type: "fileEditor/setRunningFileOperation", isRunning: false })
    }
  }

  return {
    state,
    dispatch,
    activeCodeSelectedPath,
    selectedFileUnsupported: input.selectedFileUnsupported,
    isDirty,
    onSelectPath: handleSelectPath,
    onCloseTab: handleCloseTab,
    onSaveFile: handleSaveFile,
    onResolveConflict: handleResolveConflict,
    onCreateFile: handleCreateFile,
    onRunFileOperation: handleRunFileOperation,
    onDeleteSelectedFile: handleDeleteSelectedFile,
    confirmDiscardChanges: discardConfirmation.confirmDiscardChanges,
    discardConfirmation,
    searchReplace,
  }
}

export function FileEditorContainer(input: FileEditorContainerProps) {
  const { controller } = input
  const { dispatch, state } = controller

  return (
    <>
      <CodeWorkspace
        workspaceId={input.workspaceId}
        workspaceName={input.workspaceName}
        workspaceRoot={input.workspaceRoot}
        tree={input.tree}
        treeTruncated={input.treeTruncated}
        selectedPath={controller.activeCodeSelectedPath}
        fileLoading={input.fileLoading}
        codeContent={state.codeContent}
        conflict={state.conflict}
        onResolveConflict={controller.onResolveConflict}
        draftRestored={state.draftRestored}
        draftPersistenceFailed={state.draftPersistenceStatus === "failed"}
        onDismissDraftNotice={() => dispatch({ type: "fileEditor/dismissDraftNotice" })}
        selectedFileUnsupported={controller.selectedFileUnsupported}
        isDirty={controller.isDirty}
        isSaving={state.isSavingFile}
        isCreatingFile={state.isCreatingFile}
        fileSearch={state.fileSearch}
        searchReplace={controller.searchReplace}
        fileOperationTargetPath={state.fileOperationTargetPath}
        deleteConfirmation={state.deleteConfirmation}
        isRunningFileOperation={state.isRunningFileOperation}
        newFilePath={state.newFilePath}
        newFileTemplate={state.newFileTemplate}
        newFileTitle={state.newFileTitle}
        onSelectPath={controller.onSelectPath}
        onChangeContent={(content) => dispatch({ type: "fileEditor/setCodeContent", content })}
        onSave={controller.onSaveFile}
        onCreateFile={controller.onCreateFile}
        onChangeFileSearch={(query) => dispatch({ type: "fileEditor/setFileSearch", query })}
        onChangeFileOperationTargetPath={(path) => dispatch({ type: "fileEditor/setFileOperationTargetPath", path })}
        onChangeDeleteConfirmation={(value) => dispatch({ type: "fileEditor/setDeleteConfirmation", value })}
        onRunFileOperation={controller.onRunFileOperation}
        onDeleteSelectedFile={controller.onDeleteSelectedFile}
        onChangeNewFilePath={(path) => dispatch({ type: "fileEditor/setNewFilePath", path })}
        onChangeNewFileTemplate={(template) => {
          dispatch({ type: "fileEditor/setNewFileTemplate", template: template as FileTemplateId })
          dispatch({
            type: "fileEditor/setNewFilePath",
            path: state.newFilePath.trim() && !isDefaultNewFilePath(state.newFilePath)
              ? state.newFilePath
              : getDefaultNewFilePath(template),
          })
        }}
        onChangeNewFileTitle={(title) => dispatch({ type: "fileEditor/setNewFileTitle", title })}
      />
      <ConfirmDialog
        open={controller.discardConfirmation.open}
        onOpenChange={controller.discardConfirmation.onOpenChange}
        title={studioT("studio.files.discardTitle")}
        description={studioT("studio.files.discardDescription")}
        confirmLabel={studioT("studio.files.discardConfirm")}
        isPending={false}
        onConfirm={controller.discardConfirmation.onConfirm}
        testId="file-editor-discard-changes-confirm"
      />
    </>
  )
}
