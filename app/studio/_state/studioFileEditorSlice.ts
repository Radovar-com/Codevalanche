// File editor slice of the studio reducer: code content, tabs, file ops,
// and the external-change reconciliation state machine (conflicts, save
// echoes, stale-read guard). Reconciliation never overwrites a dirty buffer.

import { normalizeCodevalancheStudioEditorLineEndings } from "../_components/CodevalancheStudioCodeWorkspace.helpers.ts"

import type { StudioAction, StudioState } from "./studioReducer.ts"
import type { CreateInitialStudioStateInput, StudioFileEditorState } from "./studioReducer.ts"

export function createInitialStudioFileEditorState(
  input: Pick<
    CreateInitialStudioStateInput,
    "selectedPath" | "selectedFileContent" | "selectedWorkspaceId" | "selectedAgentCopy" | "defaultNewFilePath"
  > = {},
): StudioFileEditorState {
  const content = input.selectedFileContent || ""
  return {
    codeContent: content,
    baselineCodeContent: content,
    baselineIsAbsent: false,
    conflict: null,
    pendingSaveContent: null,
    serverReadSeq: 0,
    serverWorkspaceId: input.selectedWorkspaceId ?? null,
    serverPath: input.selectedPath ?? null,
    serverAgentCopy: input.selectedAgentCopy ?? null,
    draftRestored: false,
    draftPersistenceStatus: "idle",
    isSavingFile: false,
    newFilePath: input.defaultNewFilePath || "app/new-flow/page.tsx",
    newFileTemplate: "route_page",
    newFileTitle: "",
    isCreatingFile: false,
    fileOperationTargetPath: "",
    deleteConfirmation: "",
    isRunningFileOperation: false,
    fileSearch: "",
    openCodeFileTabs: input.selectedPath ? [input.selectedPath] : [],
  }
}

export function reduceStudioFileEditor(state: StudioState, action: StudioAction): StudioState {
  switch (action.type) {
    case "fileEditor/setCodeContent":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          codeContent: action.content,
          draftPersistenceStatus: "idle",
        },
      }
    case "fileEditor/markSaved": {
      // The file keeps its own byte-order mark and line endings: the answer
      // carries what it holds when that is not the text sent. Words typed
      // while the save ran stay.
      const written = typeof action.written === "string" ? action.written : action.content
      const { codeContent: buffer, pendingSaveContent, conflict } = state.fileEditor
      const sent = normalizeCodevalancheStudioEditorLineEndings(action.content)
      const unchanged = normalizeCodevalancheStudioEditorLineEndings(buffer) === sent
      // A refresh can observe our BOM or EOL conversion before the PUT replies.
      // Settle only this save's exact echo, never an unrelated edit or unsure draft.
      const ownEcho = pendingSaveContent === action.content && written !== action.content
        && conflict?.kind === "external_edit" && !conflict.unsureDraft && conflict.theirs === written
        && normalizeCodevalancheStudioEditorLineEndings(written).replace(/^\uFEFF/, "") === sent.replace(/^\uFEFF/, "")
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          codeContent: written !== action.content && unchanged ? written : buffer,
          baselineCodeContent: written,
          conflict: ownEcho ? null : conflict,
          baselineIsAbsent: false,
          pendingSaveContent: null,
          draftRestored: false,
          draftPersistenceStatus: "idle",
        },
      }
    }
    case "fileEditor/setSaving":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          isSavingFile: action.isSaving,
          pendingSaveContent: action.isSaving ? state.fileEditor.pendingSaveContent : null,
        },
      }
    case "fileEditor/beginSave":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          isSavingFile: true,
          pendingSaveContent: action.pendingContent,
        },
      }
    case "fileEditor/reconcileServerFile":
      return reconcileServerFile(state, action)
    case "fileEditor/reconcileServerUnsupported":
      return reconcileServerUnsupported(state, action)
    case "fileEditor/resolveConflictReloadTheirs": {
      const conflict = state.fileEditor.conflict
      if (!conflict) return state
      if (conflict.kind === "external_unsupported") return state
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          codeContent: conflict.theirs ?? "",
          baselineCodeContent: conflict.theirs ?? "",
          baselineIsAbsent: conflict.kind === "external_delete",
          conflict: null,
          draftPersistenceStatus: "idle",
        },
      }
    }
    case "fileEditor/resolveConflictKeepOurs": {
      const conflict = state.fileEditor.conflict
      if (!conflict) return state
      if (conflict.kind === "external_unsupported") return state
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          baselineCodeContent: conflict.theirs ?? "",
          baselineIsAbsent: conflict.theirs === null,
          conflict: null,
          draftPersistenceStatus: "idle",
        },
      }
    }
    case "fileEditor/restoreDraft": {
      const editor = state.fileEditor
      const isLiveDirty =
        normalizeCodevalancheStudioEditorLineEndings(editor.codeContent)
          !== normalizeCodevalancheStudioEditorLineEndings(editor.baselineCodeContent)
      // A buffer the user is already typing in always wins over a stored draft.
      if (isLiveDirty) return state
      if (!action.unsure && action.serverContent !== null && action.serverContent === action.baseline) {
        return {
          ...state,
          fileEditor: {
            ...editor,
            codeContent: action.content,
            baselineCodeContent: action.baseline,
            baselineIsAbsent: false,
            conflict: null,
            draftRestored: true,
            draftPersistenceStatus: "saved",
          },
        }
      }
      // The file moved on (edited or deleted) while the draft slept: restore
      // ours and surface the difference as a typed conflict. So does a draft
      // that may belong to another copy, whatever this file holds.
      return {
        ...state,
        fileEditor: {
          ...editor,
          codeContent: action.content,
          baselineCodeContent: action.baseline,
          baselineIsAbsent: false,
          conflict: {
            kind: action.serverContent === null ? "external_delete" : "external_edit",
            base: action.baseline,
            theirs: action.serverContent,
            ...(action.unsure ? { unsureDraft: true as const } : {}),
          },
          draftRestored: true,
          draftPersistenceStatus: "saved",
        },
      }
    }
    case "fileEditor/dismissDraftNotice":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          draftRestored: false,
        },
      }
    case "fileEditor/setDraftPersistenceStatus":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          draftPersistenceStatus: action.status,
        },
      }
    case "fileEditor/resolveConflictMerge": {
      const conflict = state.fileEditor.conflict
      if (!conflict) return state
      if (conflict.kind === "external_unsupported") return state
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          codeContent: action.merged,
          baselineCodeContent: conflict.theirs ?? "",
          baselineIsAbsent: conflict.theirs === null,
          conflict: null,
          draftPersistenceStatus: "idle",
        },
      }
    }
    case "fileEditor/setCreating":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          isCreatingFile: action.isCreating,
        },
      }
    case "fileEditor/setFileSearch":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          fileSearch: action.query,
        },
      }
    case "fileEditor/setOpenTabs":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          openCodeFileTabs: action.tabs,
        },
      }
    case "fileEditor/ensureOpenTab":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          openCodeFileTabs: state.fileEditor.openCodeFileTabs.includes(action.path)
            ? state.fileEditor.openCodeFileTabs
            : [...state.fileEditor.openCodeFileTabs, action.path].slice(-8),
        },
      }
    case "fileEditor/setFileOperationTargetPath":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          fileOperationTargetPath: action.path,
        },
      }
    case "fileEditor/setDeleteConfirmation":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          deleteConfirmation: action.value,
        },
      }
    case "fileEditor/setRunningFileOperation":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          isRunningFileOperation: action.isRunning,
        },
      }
    case "fileEditor/setNewFilePath":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          newFilePath: action.path,
        },
      }
    case "fileEditor/setNewFileTemplate":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          newFileTemplate: action.template,
        },
      }
    case "fileEditor/setNewFileTitle":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          newFileTitle: action.title,
        },
      }
    case "fileEditor/resetForSelectedFile":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          codeContent: action.content,
          baselineCodeContent: action.content,
          baselineIsAbsent: false,
          conflict: null,
          pendingSaveContent: null,
          draftRestored: false,
          draftPersistenceStatus: "idle",
          deleteConfirmation: "",
        },
      }
    case "fileEditor/resetTabsForWorkspace":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          openCodeFileTabs: action.selectedPath ? [action.selectedPath] : [],
        },
      }
    case "fileEditor/resetOperationTarget":
      return {
        ...state,
        fileEditor: {
          ...state.fileEditor,
          fileOperationTargetPath: action.targetPath,
          deleteConfirmation: "",
        },
      }
    case "fileEditor/reset":
      return {
        ...state,
        fileEditor: createInitialStudioFileEditorState(),
      }
    default:
      return state
  }
}

/** The buffer holds a draft nobody has yet said belongs to this file. */
export function isUnsureStudioFileDraft(conflict: StudioFileEditorState["conflict"]) {
  return conflict !== null && conflict.kind !== "external_unsupported" && conflict.unsureDraft === true
}

// Decides what a fresh server read means for the open buffer. The invariants,
// in order: stale reads are ignored; a different file adopts wholesale; our
// own save echo rebases the baseline; unchanged disk is a no-op; a clean
// buffer refreshes truthfully; a dirty buffer NEVER gets overwritten — the
// external content is captured as a typed base/ours/theirs conflict instead.
function reconcileServerFile(
  state: StudioState,
  action: Extract<StudioAction, { type: "fileEditor/reconcileServerFile" }>,
): StudioState {
  const editor = state.fileEditor
  if (action.seq <= editor.serverReadSeq) return state
  const withRead = {
    ...editor,
    serverReadSeq: action.seq,
    serverWorkspaceId: action.workspaceId,
    serverPath: action.path,
    serverAgentCopy: action.agentCopy ?? null,
  }

  // The same path in another copy is another file, as in another project: its
  // unsaved text is kept as that copy's draft.
  const isWorkspaceSwitch = action.workspaceId !== editor.serverWorkspaceId
    || (action.agentCopy ?? null) !== editor.serverAgentCopy
  const isFileSwitch = isWorkspaceSwitch || action.path !== editor.serverPath
  const isDirty = editor.baselineIsAbsent || (
    normalizeCodevalancheStudioEditorLineEndings(editor.codeContent)
      !== normalizeCodevalancheStudioEditorLineEndings(editor.baselineCodeContent)
  )
  if (!isWorkspaceSwitch && isFileSwitch && (isDirty || editor.conflict !== null)) return state
  if (isFileSwitch) {
    return {
      ...state,
      fileEditor: {
        ...withRead,
        codeContent: action.content ?? "",
        baselineCodeContent: action.content ?? "",
        baselineIsAbsent: action.content === null,
        conflict: null,
        pendingSaveContent: null,
        draftPersistenceStatus: "idle",
        draftRestored: false,
      },
    }
  }

  const unsureDraft: { unsureDraft?: true } = isUnsureStudioFileDraft(editor.conflict) ? { unsureDraft: true } : {}
  if (action.content === null) {
    return {
      ...state,
      fileEditor: {
        ...withRead,
        conflict: {
          kind: "external_delete",
          base: editor.conflict?.base ?? editor.baselineCodeContent,
          theirs: null,
          ...unsureDraft,
        },
      },
    }
  }

  if (editor.pendingSaveContent !== null && action.content === editor.pendingSaveContent) {
    return {
      ...state,
      fileEditor: {
        ...withRead,
        baselineCodeContent: action.content,
        baselineIsAbsent: false,
        pendingSaveContent: null,
      },
    }
  }

  if (!editor.baselineIsAbsent && action.content === editor.baselineCodeContent) {
    // Disk matches the buffer's base again (includes an identical recreate
    // after an external delete): nothing external is left to resolve.
    if (unsureDraft.unsureDraft) return { ...state, fileEditor: withRead }
    return { ...state, fileEditor: { ...withRead, conflict: null } }
  }

  if (!isDirty && editor.conflict === null) {
    return {
      ...state,
      fileEditor: {
        ...withRead,
        codeContent: action.content,
        baselineCodeContent: action.content,
        baselineIsAbsent: false,
        draftPersistenceStatus: "idle",
      },
    }
  }

  return {
    ...state,
    fileEditor: {
      ...withRead,
      conflict: {
        kind: "external_edit",
        base: editor.conflict?.base ?? editor.baselineCodeContent,
        theirs: action.content,
        ...unsureDraft,
      },
    },
  }
}

function reconcileServerUnsupported(
  state: StudioState,
  action: Extract<StudioAction, { type: "fileEditor/reconcileServerUnsupported" }>,
): StudioState {
  const editor = state.fileEditor
  if (action.seq <= editor.serverReadSeq) return state
  return {
    ...state,
    fileEditor: {
      ...editor,
      serverReadSeq: action.seq,
      serverWorkspaceId: action.workspaceId,
      serverPath: action.path,
      serverAgentCopy: action.agentCopy ?? null,
      conflict: {
        kind: "external_unsupported",
        base: editor.conflict?.base ?? editor.baselineCodeContent,
        theirs: null,
        unsupportedKind: action.kind,
        sizeBytes: action.sizeBytes,
      },
    },
  }
}
