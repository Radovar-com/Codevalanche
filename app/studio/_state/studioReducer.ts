"use client"

import type { CodevalancheWorkspacePreviewSession } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAgentRequestMode,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type {
  ChatModelIntelligenceLevel,
  CodevalancheChatModelOption,
  CodevalancheChatModelsFallbackReason,
  CodevalancheChatModelsStatus,
  CodevalancheProviderCatalogState,
  CodevalancheStudioModelPickerAnchor,
} from "@/app/studio/_components/CodevalancheStudioModelPicker"
import type { CodevalancheStudioAgentLiveStatus } from "@/app/studio/_components/runningAgentProgressModel"
import type { CodevalancheStudioSteerSegmentMark } from "@/app/studio/_components/containers/codevalancheStudioSteerSegments"
import type { CodevalancheProviderConnectionEntry } from "@/lib/ai/codevalancheProviderConnections.ts"

import { reduceStudioPreview } from "./studioPreviewSlice.ts"
import { createInitialStudioInspectorState, reduceStudioInspector } from "./studioInspectorSlice.ts"
import { createInitialStudioFileEditorState, reduceStudioFileEditor } from "./studioFileEditorSlice.ts"
import { createInitialStudioChatState, createInitialStudioChatPlanState, reduceStudioChat } from "./studioChatSlice.ts"

export {
  createInitialStudioChatState,
  createInitialStudioChatPlanState,
}

// Annotate is the single inspector experience; the retired "edit" component
// inspector left the vocabulary with its subsystem (owner decision 2026-08-17).
type StudioInspectorMode = "annotate" | null
type StudioFileTemplateId = "route_page" | "component" | "contract"

export type StudioPreviewState = {
  session: CodevalancheWorkspacePreviewSession | null
  isMutating: boolean
  refreshKey: number
  isToolbarExpanded: boolean
}

export type StudioInspectorState = {
  mode: StudioInspectorMode
  ready: boolean
  runtimeError: string | null
}

export type StudioFileEditorConflict =
  | {
    kind: "external_edit" | "external_delete"
    base: string
    theirs: string | null
    // The text comes from a draft that may belong to the same file in another
    // copy: only the person settles it, never a disk that matches its base.
    unsureDraft?: true
  }
  | {
    kind: "external_unsupported"
    base: string
    theirs: null
    unsupportedKind: "binary" | "not_utf8" | "too_large"
    sizeBytes: number
  }

export type StudioFileEditorState = {
  codeContent: string
  baselineCodeContent: string
  // True when the buffer targets a file that no longer exists on disk
  // (external delete, kept ours): saves must use the "absent" CAS preimage.
  baselineIsAbsent: boolean
  conflict: StudioFileEditorConflict | null
  // Content of the save currently in flight, so its echo (from a refresh or
  // the watcher) is recognized as our own write instead of an external edit.
  pendingSaveContent: string | null
  // Identity of the server read the baseline came from; reconcile ignores
  // reads with an older sequence so a stale response can't clobber the buffer.
  serverReadSeq: number
  serverWorkspaceId: string | null
  serverPath: string | null
  // The conversation whose agent copy the read came from; null for the project folder.
  serverAgentCopy: string | null
  // True right after a durable draft was restored into the buffer, so the
  // UI can tell the user why the editor is dirty.
  draftRestored: boolean
  draftPersistenceStatus: "idle" | "saved" | "failed"
  isSavingFile: boolean
  newFilePath: string
  newFileTemplate: StudioFileTemplateId
  newFileTitle: string
  isCreatingFile: boolean
  fileOperationTargetPath: string
  deleteConfirmation: string
  isRunningFileOperation: boolean
  fileSearch: string
  /**
   * Which files the route has actually opened.
   *
   * NOT a tab strip: nothing renders one. This is the gate that stops the
   * editor showing a file the route never opened, and what drops a file that
   * was deleted underneath it. The tab href/label/close controller surface
   * that had no renderer was removed rather than wired.
   */
  openCodeFileTabs: string[]
}

export type StudioChatPendingAttachment = {
  localId: string
  id: string | null
  batchId: string
  fileName: string
  mimeType: string
  sizeBytes: number
  kind: "image" | "document"
  previewUrl: string | null
  previewText?: string | null
  status: "uploading" | "ready" | "error"
  error: string | null
  /** Exact character and line counts for text intercepted by the large-paste path. */
  largePaste?: import("../_components/codevalancheStudioComposerPasteModel.ts").StudioComposerPasteCounts
}

/**
 * Where a queued follow-up stands, as the composer's list shows it.
 *
 * `queued` waits in the durable queue; `sending` is claimed by this or another
 * Studio session and has not started a run yet; `sent` has a server run and
 * stays listed until that run ends; `failed` refused to start after the drain
 * coordinator's whole budget and waits for the user's Retry. A client
 * projection only: the server payload schema is strict and never sees it.
 */
/**
 * Why a held queue is held (8 Nov 2026), as the queue authority names it:
 * `stopped` the person pressed Stop; `could_not_start` the app could not start
 * the agent for the first message; `previous_failed` the run before it failed;
 * `session_expired` the person's session ended and the queue waits for sign-in.
 */
export type StudioChatQueuePauseReason = "stopped" | "could_not_start" | "previous_failed" | "session_expired"

export type StudioChatQueuedPromptDelivery =
  | { state: "queued" }
  | { state: "paused"; pauseReason?: StudioChatQueuePauseReason; previousFailure?: { rowId: string; body: string }
    /** SOL-24n 0009: this row waited in a paused queue when a newer message was sent; it stays not sent until Retry. */
    held?: true
    /** The sent message this row was: the agent gave it back unread at Stop. The chat no longer shows it as sent. */
    returnedMessageId?: string }
  // `steer`: on its way into the live run, whose own row shows it; otherwise claimed to start a run.
  | { state: "sending"; steer?: true }
  | { state: "sent"; serverRunId: string | null }
  | { state: "failed" }
  | { state: "blocked"; reason: string }
  // A Steer delivery whose outcome can no longer be confirmed. Not runnable,
  // never retried on its own: the row waits for the user to send it again or
  // discard it (mandate 12.2).
  | { state: "delivery_unknown" }

export type StudioChatPromptDraft = {
  executionContext?: import("../../../lib/codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  /** New plain-text Steer intent awaiting this exact run's first native input boundary. */
  startupSteer?: { runId: string; messageId: string; origin: "refused" | "new" }
  queuePayloadVersion?: 2
  id: string
  conversationId?: string
  body: string
  displayBody?: string
  createdAt: string
  workspaceRevision?: string
  attachments: StudioChatPendingAttachment[]
  modelId: string
  /** Selection-time connection identity, revalidated by the server. */
  modelChoice?: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheModelChoice
  /** Exact native harness permission selected for this turn. */
  nativePermission?: import("../../../lib/ai/codevalancheNativePermission.ts").CodevalancheNativePermission | null
  /** Exact, submit-time-ratified native Fast request field. */
  nativeParameter?: import("../../../lib/ai/codevalancheComposerFastModeCapability.ts").CodevalancheComposerNativeParameter
  /** Whole binding that authorized a durable queued native parameter. */
  nativeParameterBindingKey?: string
  reasoningEffort: ChatModelIntelligenceLevel | null
  mode: CodevalancheWorkspaceAgentRequestMode
  attachmentBatchId?: string
  replaceRunId?: string | null
  /** Explicit Studio Retry lineage for native desktop publication recovery. */
  retryOfRunId?: string | null
  /**
   * Canonical composer reference spellings (file://, thread://, quote://,
   * attachment://). Kept as spellings, not parsed objects, so a draft survives
   * storage and a spelling this build cannot read is refused at submit rather
   * than silently dropped on restore.
   */
  references?: string[]
  /**
   * Client projection of the durable queue row's delivery state. Set by
   * `projectQueueSnapshotToRunPrompts`; absent on a draft that never came from a
   * snapshot. Never copied into a server payload (the schema is strict).
   */
  queueDelivery?: StudioChatQueuedPromptDelivery
}

export type StudioChatEntryAttachmentSummary = {
  id: string
  batchId?: string
  fileName: string
  mimeType: string
  sizeBytes: number
  kind: "image" | "document"
}

export type StudioChatLocalEntry = {
  id: string
  role: "user" | "assistant"
  title: string
  body: string
  createdAt: string
  modelId: string
  runId?: string | null
  /** The queue row this message was before its run started. */
  queueRowId?: string
  status?: CodevalancheStudioAgentLiveStatus
  statusLabel?: string
  errorMessage?: string
  assistantTechnicalStatus?: "applied" | "rejected" | "failed"
  /** Bounded chip summaries for submitted user turns; never bytes or previews. */
  attachments?: StudioChatEntryAttachmentSummary[]
  /**
   * Item 2: where messages steered into this answer's run split it, as offsets
   * into `body` (see `codevalancheStudioSteerSegments.ts`). Display only.
   */
  steerSegments?: CodevalancheStudioSteerSegmentMark[]
  /** Item 2: the streamed words of the earlier pieces once `body` is only the final answer. */
  steerSegmentLead?: string
}

export type StudioChatRunLocalEntry = StudioChatLocalEntry | (Omit<StudioChatLocalEntry, "modelId"> & {
  modelChoice: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheAgentDefaultChoice
  modelId?: never
})

type StudioChatPlanStep = {
  id: string
  title: string
  description?: string | null
}

export type StudioChatPlanState = {
  status: "idle" | "proposed" | "approved" | "running" | "rejected"
  planId: string | null
  summary: string
  steps: StudioChatPlanStep[]
  editedAt: string | null
}

export type StudioChatRunSelectionState =
  | { selectedChatModelId: string; selectedChatModelChoice?: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheModelChoice; selectedChatRunChoice?: never }
  | { selectedChatRunChoice: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheAgentDefaultChoice; selectedChatModelId?: never; selectedChatModelChoice?: never }

export type StudioChatState = {
  /** Sent messages the agent gave back unread at Stop; a late answer about one never shows it as sent again. */
  returnedMessageIds?: readonly string[]
  agentPrompt: string
  /**
   * Canonical composer reference spellings for the NEXT turn, held beside the
   * prompt body because they belong to the same draft. Panel-local state was
   * the wrong home: it never reached the durable draft, it survived a
   * conversation switch, and it therefore leaked one conversation's quotes into
   * the next message. Per-conversation chat state fixes all three at once.
   */
  composerReferences: string[]
  chatModelOptions: CodevalancheChatModelOption[]
  chatModelsStatus: CodevalancheChatModelsStatus
  chatModelsFallbackReason: CodevalancheChatModelsFallbackReason
  /** Nonpersisted catalog provenance; shared observations cannot apply automatic selections. */
  chatModelsReadOnlyPresentation?: boolean
  /**
   * The typed per-provider connection verdicts served beside the models. The
   * models response has declared them for a long time and nothing in Studio
   * kept or rendered one; the composer needs them to say WHY a selected model
   * cannot run (audit 2026-09-11 #13).
   */
  chatModelConnections: readonly CodevalancheProviderConnectionEntry[]
  /**
   * 4B.1's per-provider catalog states, kept so the picker can say WHICH
   * provider is still loading, stale or refusing. Empty until an answer carries
   * them; a host that publishes none leaves the last known list standing, the
   * same rule `chatModelConnections` follows.
   */
  chatProviderCatalogs: readonly CodevalancheProviderCatalogState[]
  chatConfiguredConnectionInventory?: import("../../../lib/ai/codevalancheConfiguredConnections.ts").CodevalancheConfiguredConnectionInventory | null
  chatModelPickerOpen: boolean
  chatModelPickerView: "root" | "models"
  chatModelPickerAnchor: CodevalancheStudioModelPickerAnchor | null
  isRunningAgent: boolean
  runningStatusIndex: number
  runningStatusLabel: string
  runningElapsedMs: number
  /** Local activation clock for the live timer; never the prompt enqueue time. */
  runningStartedAtMs: number | null
  pendingPrompt: import("../_components/containers/studioComposerRunDraftStorage.ts").StudioChatRunPromptDraft | null
  queuedPrompts: import("../_components/containers/studioComposerRunDraftStorage.ts").StudioChatRunPromptDraft[]
  localEntries: StudioChatRunLocalEntry[]
  plan: StudioChatPlanState
  attachmentBatchId: string
  pendingChatAttachments: StudioChatPendingAttachment[]
  latestRun: CodevalancheWorkspaceAgentLoopRun | null
  copiedChatMessageId: string | null
  collapsedChangedFilesByMessageId: Record<string, boolean>
  showScrollToBottom: boolean
} & StudioChatRunSelectionState

export type StudioState = {
  preview: StudioPreviewState
  inspector: StudioInspectorState
  fileEditor: StudioFileEditorState
  chat: StudioChatState
}

export type CreateInitialStudioStateInput = {
  previewSession: CodevalancheWorkspacePreviewSession | null
  selectedPath?: string | null
  selectedFileContent?: string | null
  selectedAgentCopy?: string | null
  selectedWorkspaceId?: string | null
  defaultNewFilePath?: string
  chatModelOptions?: CodevalancheChatModelOption[]
  selectedChatModelId?: string
  /**
   * Defaults to "loading". A mount seeded from the desktop model-discovery
   * replay cache (`resolveStudioChatBootstrapModels`) passes the cached
   * answer's OWN status here, so the picker paints the real model name at
   * first paint instead of the generic "Select model" trigger the
   * `chatModelsStatus === "loading"` gate renders for — the live refetch that
   * always follows still corrects it if anything drifted.
   */
  chatModelsStatus?: CodevalancheChatModelsStatus
  attachmentBatchId?: string
}

export type StudioAction =
  | { type: "preview/setSession"; session: CodevalancheWorkspacePreviewSession | null }
  | { type: "preview/setMutating"; isMutating: boolean }
  | { type: "preview/incrementRefreshKey" }
  | { type: "preview/setToolbarExpanded"; expanded: boolean }
  | { type: "preview/toggleToolbarExpanded" }
  | { type: "preview/resetForWorkspace"; session: CodevalancheWorkspacePreviewSession | null }
  | { type: "inspector/setMode"; mode: StudioInspectorMode }
  | { type: "inspector/toggleMode"; mode: Exclude<StudioInspectorMode, null> }
  | { type: "inspector/setReady"; ready: boolean }
  | { type: "inspector/setRuntimeError"; error: string | null }
  | { type: "inspector/clearSelection" }
  | { type: "inspector/resetForSession" }
  | { type: "inspector/reset" }
  | { type: "fileEditor/setCodeContent"; content: string }
  | { type: "fileEditor/markSaved"; content: string; written?: unknown }
  | { type: "fileEditor/setSaving"; isSaving: boolean }
  | { type: "fileEditor/beginSave"; pendingContent: string }
  | {
    type: "fileEditor/reconcileServerFile"
    workspaceId: string | null
    agentCopy?: string | null
    path: string | null
    content: string | null
    seq: number
  }
  | {
    type: "fileEditor/reconcileServerUnsupported"
    workspaceId: string | null
    agentCopy?: string | null
    path: string | null
    kind: "binary" | "not_utf8" | "too_large"
    sizeBytes: number
    seq: number
  }
  | { type: "fileEditor/resolveConflictReloadTheirs" }
  | { type: "fileEditor/resolveConflictKeepOurs" }
  | { type: "fileEditor/resolveConflictMerge"; merged: string }
  | {
    type: "fileEditor/restoreDraft"
    content: string
    baseline: string
    serverContent: string | null
    /** True when the draft may belong to the same file in another copy. */
    unsure?: boolean
  }
  | { type: "fileEditor/dismissDraftNotice" }
  | {
    type: "fileEditor/setDraftPersistenceStatus"
    status: "idle" | "saved" | "failed"
  }
  | { type: "fileEditor/setCreating"; isCreating: boolean }
  | { type: "fileEditor/setFileSearch"; query: string }
  | { type: "fileEditor/setOpenTabs"; tabs: string[] }
  | { type: "fileEditor/ensureOpenTab"; path: string }
  | { type: "fileEditor/setFileOperationTargetPath"; path: string }
  | { type: "fileEditor/setDeleteConfirmation"; value: string }
  | { type: "fileEditor/setRunningFileOperation"; isRunning: boolean }
  | { type: "fileEditor/setNewFilePath"; path: string }
  | { type: "fileEditor/setNewFileTemplate"; template: StudioFileTemplateId }
  | { type: "fileEditor/setNewFileTitle"; title: string }
  | { type: "fileEditor/resetForSelectedFile"; content: string }
  | { type: "fileEditor/resetTabsForWorkspace"; selectedPath: string | null }
  | { type: "fileEditor/resetOperationTarget"; targetPath: string }
  | { type: "fileEditor/reset" }
  | { type: "chat/setPrompt"; prompt: string }
  | { type: "chat/setComposerReferences"; references: readonly string[] }
  | {
    type: "chat/setModelDiscovery"
    models: CodevalancheChatModelOption[]
    status: CodevalancheChatModelsStatus
    fallbackReason: CodevalancheChatModelsFallbackReason
    defaultModelId?: string | null
    connections?: readonly CodevalancheProviderConnectionEntry[] | null
    providerCatalogs?: readonly CodevalancheProviderCatalogState[] | null
    configuredConnectionInventory?: import("../../../lib/ai/codevalancheConfiguredConnections.ts").CodevalancheConfiguredConnectionInventory | null
  }
  | { type: "chat/setModelsStatus"; status: CodevalancheChatModelsStatus; fallbackReason: CodevalancheChatModelsFallbackReason }
  | { type: "chat/adoptModelCatalogPresentation"; models?: CodevalancheChatModelOption[]; status: CodevalancheChatModelsStatus;
    fallbackReason: CodevalancheChatModelsFallbackReason; connections?: readonly CodevalancheProviderConnectionEntry[] | null;
    providerCatalogs?: readonly CodevalancheProviderCatalogState[] | null; configuredConnectionInventory?: import("../../../lib/ai/codevalancheConfiguredConnections.ts").CodevalancheConfiguredConnectionInventory | null }
  | { type: "chat/setSelectedModelId"; modelId: string }
  | ({ type: "chat/setSelectedRunModelChoice" } & ({ choice: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheAgentDefaultChoice; modelId?: never } | { choice: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheModelChoice; modelId: string }))
  | { type: "chat/setModelPickerOpen"; open: boolean }
  | { type: "chat/setModelPickerView"; view: "root" | "models" }
  | { type: "chat/setModelPickerAnchor"; anchor: CodevalancheStudioModelPickerAnchor | null }
  | { type: "chat/setRunning"; isRunning: false }
  | { type: "chat/setRunning"; isRunning: true; startedAtMs: number }
  | { type: "chat/setRunningProgress"; statusIndex?: number; elapsedMs: number; label?: string }
  /**
   * Re-anchor the live row's clock to the run's SERVER-derived start. The local
   * clock is set once at submit time and any reattachment resets it, which is
   * how a row read "Starting workspace run 0s" thirteen minutes in (D12). This
   * never flips `isRunningAgent`; it only corrects where the count starts.
   */
  | { type: "chat/setRunningStartedAt"; startedAtMs: number }
  | { type: "chat/resetRunningProgress" }
  | { type: "chat/setPendingPrompt"; prompt: import("../_components/containers/studioComposerRunDraftStorage.ts").StudioChatRunPromptDraft | null }
  | { type: "chat/setQueuedPrompts"; prompts: import("../_components/containers/studioComposerRunDraftStorage.ts").StudioChatRunPromptDraft[] }
  | { type: "chat/addQueuedPrompt"; prompt: import("../_components/containers/studioComposerRunDraftStorage.ts").StudioChatRunPromptDraft }
  | { type: "chat/addLocalEntries"; entries: StudioChatRunLocalEntry[] }
  | { type: "chat/appendLocalEntryBody"; entryId: string; text: string }
  | { type: "chat/replaceLocalEntryBody"; entryId: string; text: string }
  /**
   * Item 2: the run's next words go below these steered messages. Marks the
   * entry at its current length plus `skip`: the item seam about to be
   * appended, or a negative count when a fallback pickup confirms a boundary
   * the stream already passed.
   */
  | { type: "chat/markLocalEntrySteerSegments"; entryId: string; steerMessageIds: string[]; skip: number }
  | { type: "chat/setLocalEntryStatus"; entryId: string; status: CodevalancheStudioAgentLiveStatus }
  | { type: "chat/removeLocalEntries"; entryIds: string[] }
  | { type: "chat/planProposed"; planId: string; summary: string; steps: StudioChatPlanStep[] }
  | { type: "chat/planEdited"; summary: string; steps: StudioChatPlanStep[]; editedAt: string }
  | { type: "chat/planApproved" }
  | { type: "chat/planRunStarted" }
  | { type: "chat/planRejected" }
  | { type: "chat/planReset" }
  | { type: "chat/setAttachmentBatchId"; batchId: string }
  | { type: "chat/setPendingAttachments"; attachments: StudioChatPendingAttachment[] }
  | { type: "chat/addPendingAttachment"; attachment: StudioChatPendingAttachment }
  | { type: "chat/updatePendingAttachment"; localId: string; patch: Partial<StudioChatPendingAttachment> }
  | { type: "chat/removePendingAttachment"; localId: string }
  | { type: "chat/removePendingAttachments"; localIds: string[] }
  | { type: "chat/setLatestRun"; run: CodevalancheWorkspaceAgentLoopRun | null }
  | { type: "chat/setCopiedMessageId"; messageId: string | null }
  | { type: "chat/toggleChangedFiles"; messageId: string }
  | { type: "chat/setShowScrollToBottom"; show: boolean }
  | { type: "chat/resetForWorkspace" }
  | { type: "chat/replaceState"; chat: StudioChatState }

export function createInitialStudioState(input: CreateInitialStudioStateInput): StudioState {
  return {
    preview: {
      session: input.previewSession,
      isMutating: false,
      refreshKey: 0,
      isToolbarExpanded: false,
    },
    inspector: createInitialStudioInspectorState(),
    fileEditor: createInitialStudioFileEditorState(input),
    chat: createInitialStudioChatState(input),
  }
}

export function selectStudioPreviewState(state: StudioState): StudioPreviewState {
  return state.preview
}

export function selectStudioInspectorState(state: StudioState): StudioInspectorState {
  return state.inspector
}

export function selectStudioFileEditorState(state: StudioState): StudioFileEditorState {
  return state.fileEditor
}

export function selectStudioChatState(state: StudioState): StudioChatState {
  return state.chat
}

export function studioReducer(state: StudioState, action: StudioAction): StudioState {
  if (action.type.startsWith("preview/")) return reduceStudioPreview(state, action)
  if (action.type.startsWith("inspector/")) return reduceStudioInspector(state, action)
  if (action.type.startsWith("fileEditor/")) return reduceStudioFileEditor(state, action)
  if (action.type.startsWith("chat/")) return reduceStudioChat(state, action)
  return state
}
