/**
 * Owns the active composer draft for Codevalanche Studio chat: the draft ref,
 * its localStorage write-through, patch/build helpers fed from the live
 * composer inputs, and the workspace-revision getters derived from the
 * active draft.
 *
 * The helpers are plain functions recreated on every render on purpose, so
 * they observe the same render-scoped values the container handlers do.
 * Storage primitives live in studioComposerDraftStorage.
 */

import { useRef } from "react"
import { writeStudioComposerDraftStateDurably } from "./studioComposerDraftContinuityActions.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { readStudioComposerContentIntent, isStudioComposerContentIntentCacheTrusted, noteStudioComposerContentIntentWrite } from "./studioComposerContentIntent.ts"

import type { UnsentEdit } from "./agentChatMaterializingFollowUp.ts"
import {
  buildStudioChatComposerDraftId,
  normalizeWorkspaceRevisionToken,
  readStoredComposerRunDraftState,
  writeStoredComposerRunDraftState,
  type StudioChatComposerRunDraft,
  type StudioComposerDraftStorageSubject,
} from "./studioComposerDraftStorage.ts"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel.ts"
import {
  noteStudioComposerDraftTooLongToSave,
  saveStudioWorkspaceComposerDraft,
  toStudioUiComposerDraft,
} from "./studioDurableUiStateClient.ts"
import type { ChatModelIntelligenceLevel } from "../codevalancheChatModelPolicy.ts"
import { buildCodevalancheWorkspaceRevisionToken } from "@/lib/codevalanche/workspace/workspaceRevision.ts"
import type { StudioChatPendingAttachment } from "@/app/studio/_state/studioReducer"
import { buildStudioChatComposerRunDraft, patchStudioChatComposerRunDraft, type StudioChatComposerRunDraftInputs, type StudioChatComposerRunDraftPatch } from "./studioComposerRunDraftModel.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import type {
  CodevalancheWorkspaceAgentRequestMode,
  CodevalancheWorkspaceManifest,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"

export type StudioComposerDraftInputs = Pick<StudioChatComposerRunDraftInputs, "modelId" | "modelChoice"> & {
  body: string
  attachments: StudioChatPendingAttachment[]
  attachmentBatchId: string
  reasoningEffort: ChatModelIntelligenceLevel | null
  mode: CodevalancheWorkspaceAgentRequestMode
}

export type ActiveComposerDraftEdit = StudioChatComposerRunDraftPatch
  | ((current: Readonly<StudioChatComposerRunDraft>) => StudioChatComposerRunDraftPatch | null)

/**
 * Mirrors a localStorage draft write to the durable per-workspace store.
 *
 * localStorage dies with the boot: the Tauri shell binds a new random loopback
 * origin every time it starts, so a draft that lives only there is gone after
 * a restart (measured twice on 0.2.6485). The mirror is debounced and
 * best-effort; the localStorage copy above is still the synchronous one this
 * boot reads back.
 *
 * A draft this build cannot project onto the durable shape — an over-cap body,
 * most of all — is SKIPPED rather than sent, because sending nothing would
 * clear a good stored draft and replace user text with an absence.
 */
function mirrorComposerDraftToDurableStore(
  workspaceId: string,
  conversationId: string,
  draft: StudioChatComposerRunDraft,
  changed: StudioChatComposerRunDraftPatch = draft,
) {
  // Revision observations and model bindings can arrive before durable restore.
  // An empty provisional draft cannot replace saved content unless this write
  // actually edits content (including an explicit clear or send).
  if (!draft.body.trim() && !(draft.references?.length) && !draft.attachments.length && !draft.executionContext
    && !["body", "references", "attachments", "executionContext"].some(key => Object.prototype.hasOwnProperty.call(changed, key))) return
  const durableInput = {
    body: draft.body,
    ...("modelId" in draft ? { modelId: draft.modelId } : {}),
    reasoningEffort: draft.reasoningEffort,
    mode: draft.mode,
    references: draft.references,
    executionContext: draft.executionContext,
    workspaceRevision: draft.workspaceRevision,
    attachments: draft.attachments,
    ...(draft.removedAttachments?.batchId === draft.attachmentBatchId ? { removedAttachments: draft.removedAttachments } : {}),
    updatedAt: draft.updatedAt,
  }
  const durable = toStudioUiComposerDraft({
    ...durableInput,
    ...(isCodevalancheAgentDefaultRunChoice(draft.modelChoice) ? { modelChoice: draft.modelChoice } : {}),
  })
  if (!durable && draft.body.trim().length > 0) {
    // Not sent (it would clear the stored draft), but not forgotten: the quit asks first.
    noteStudioComposerDraftTooLongToSave({ workspaceId, conversationId })
    return
  }
  // COR-Q (proba 1.1.78.6, t03-inainte-confirmare): Send gives the words their
  // admission key (`agentChatSubmitEntryActions.ts`, P14). That edit re-armed
  // the 250 ms debounce, and until admission the box keeps its pending copy in
  // window memory only, so a kill right after Send lost the words. The edit
  // that marks a send leaves at once; the restore's already-sent check
  // (`agentChatDurableDraftAlreadySent.ts`) keeps a delivered one out of the box.
  const marksSend = typeof changed.pendingAdmissionKey === "string" && changed.pendingAdmissionKey.trim().length > 0
  saveStudioWorkspaceComposerDraft({ workspaceId, conversationId, draft: durable, ...(marksSend ? { immediate: true } : {}) })
}

/**
 * Live bug #1 (owner, 9 Oct 2026): a prompt already sent came back into the
 * composer of the same conversation.
 *
 * A clear (a send, or the person emptying the box) is a REVISION, not an
 * absence: an emptied draft used to look exactly like "no draft", so any older
 * copy of the words -- a durable save still in flight when Send was pressed,
 * or one a teardown flush raced past the clear -- won on the way back into the
 * conversation. The clear now records when it happened (`clearedAt`), the
 * restore refuses a saved copy that is not newer than it, and the durable
 * store refuses a save older than its own record of the clear.
 */
function stampStudioComposerDraftClear(
  draft: StudioChatComposerRunDraft,
  changed: StudioChatComposerRunDraftPatch,
): StudioChatComposerRunDraft {
  // The last file leaving an otherwise empty draft empties it too: an older saved copy must not bring the file back.
  const editsContent = ["body", "references"].some(key => Object.prototype.hasOwnProperty.call(changed, key))
    || (changed.attachments?.length === 0 && !draft.references?.length)
  if (!editsContent || draft.body.trim()) return draft
  if (draft.references?.length) return { ...draft, copyOf: undefined }
  return { ...draft, clearedAt: draft.updatedAt, copyOf: undefined }
}

// Any real edit after Send belongs to a new draft. Explicit restore may
// still supply the previous admission key for a user-initiated retry.
function afterPendingAdmissionDraftEdit(draft: StudioChatComposerRunDraft, changed: StudioChatComposerRunDraftPatch) {
  return draft.pendingAdmissionReceipt || draft.retryAdmittedRunId
    ? { pendingAdmissionReceipt: undefined, pendingAdmissionKey: changed.pendingAdmissionKey,
        pendingAdmissionCreatedAt: changed.pendingAdmissionCreatedAt, retryAdmittedRunId: changed.retryAdmittedRunId }
    : {}
}

function clearAdmittedRetryAfterSelectionEdit(draft: StudioChatComposerRunDraft, patch: StudioChatComposerRunDraftPatch) {
  if (!draft.retryAdmittedRunId || patch.retryAdmittedRunId) return patch
  const changed = (Object.hasOwn(patch, "modelId") && patch.modelId !== draft.modelId)
    || (Object.hasOwn(patch, "reasoningEffort") && patch.reasoningEffort !== draft.reasoningEffort)
    || (Object.hasOwn(patch, "modelChoice") && JSON.stringify(patch.modelChoice) !== JSON.stringify(draft.modelChoice))
  return changed ? { ...patch, pendingAdmissionKey: undefined } : patch
}

export function useStudioComposerDraft(input: {
  storageSubject: StudioComposerDraftStorageSubject
  workspaceId: string
  conversationId: string
  selectedWorkspace: CodevalancheWorkspaceManifest
  workspaceRevisionRef: { current: string }
  getDraftInputs: () => StudioComposerDraftInputs
}) {
  const composerDraftRef = useRef<StudioChatComposerRunDraft | null>(null)
  const draftScope = (conversationId: string) =>
    JSON.stringify([input.storageSubject.tenantId, input.storageSubject.userId, input.workspaceId, conversationId])
  const scopeKey = draftScope(input.conversationId)
  const activeScopeKeyRef = useRef(scopeKey)
  const mutationVersionsRef = useRef({ content: 0, model: 0 })
  const contentIntentsByScopeRef = useRef(new Map<string, string>())
  if (activeScopeKeyRef.current !== scopeKey) {
    activeScopeKeyRef.current = scopeKey
    mutationVersionsRef.current = { content: 0, model: 0 }
    const stored = readStoredComposerRunDraftState(
      input.storageSubject,
      input.workspaceId,
      input.conversationId,
      buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    )
    composerDraftRef.current = stored?.kind === "resolved" ? stored.draft : null
  }

  /**
   * The shared draft is this render's conversation's own. Drawing the next conversation hands the draft over
   * before that conversation is on screen, so the conversation still shown can already have lost it.
   */
  const isComposerDraftScopeCurrent = () => activeScopeKeyRef.current === scopeKey

  function readScopedComposerDraft() {
    if (activeScopeKeyRef.current === scopeKey) return composerDraftRef.current
    const stored = readStoredComposerRunDraftState(
      input.storageSubject,
      input.workspaceId,
      input.conversationId,
      buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    )
    return stored?.kind === "resolved" ? stored.draft : null
  }

  function persistActiveComposerDraft(
    nextDraft: StudioChatComposerRunDraft,
    changed: StudioChatComposerRunDraftPatch = nextDraft,
    recoveredIntent?: string,
  ) {
    let draft = stampStudioComposerDraftClear(nextDraft, changed)
    // Edited or sent on screen: from here on it is a draft like any other. An upload ending, or its text
    // coming back while another conversation is open, is neither.
    if (draft.leftBehind && activeScopeKeyRef.current === scopeKey && ["body", "references", "mode", "pendingAdmissionKey"].some(key => Object.prototype.hasOwnProperty.call(changed, key))) draft = { ...draft, leftBehind: undefined }
    if (["body", "references", "attachments", "attachmentBatchId", "mode", "pendingAdmissionKey", "executionContext"]
      .some(key => Object.prototype.hasOwnProperty.call(changed, key)) && !recoveredIntent) {
      const intent = globalThis.crypto.randomUUID()
      contentIntentsByScopeRef.current.set(scopeKey, intent)
      draft = { ...draft, ...afterPendingAdmissionDraftEdit(draft, changed), contentIntent: intent }
    }
    if (recoveredIntent) draft = { ...draft, contentIntent: recoveredIntent }
    // Async callers retain their render's conversation. Its storage can still
    // be updated after a switch, but the shared ref now belongs to the new chat.
    if (activeScopeKeyRef.current === scopeKey) {
      composerDraftRef.current = draft
      // An explicit clear matters even when its resulting body is still empty.
      // Model-only choices must not prevent otherwise untouched text restoring.
      // Workspace revisions are background observations, not content intent.
      if (["body", "references", "attachments", "attachmentBatchId", "mode", "pendingAdmissionKey", "executionContext"]
        .some(key => Object.prototype.hasOwnProperty.call(changed, key))) mutationVersionsRef.current.content += 1
      if (["modelId", "modelChoice", "reasoningEffort"]
        .some(key => Object.prototype.hasOwnProperty.call(changed, key))) mutationVersionsRef.current.model += 1
    }
    try {
      writeStoredComposerRunDraftState(input.storageSubject, input.workspaceId, input.conversationId, draft)
      noteStudioComposerContentIntentWrite(scopeKey, true)
    } catch { noteStudioComposerContentIntentWrite(scopeKey, false) }
    mirrorComposerDraftToDurableStore(input.workspaceId, input.conversationId, draft, changed)
  }

  // A delivery can settle in its original conversation after navigation. Only
  // content intent invalidates consumption; visiting another scope does not.
  function captureComposerDraftSubmissionState() {
    const saved = readStoredComposerRunDraftState(input.storageSubject, input.workspaceId, input.conversationId,
      buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace))
    const draft = readScopedComposerDraft() ?? (saved?.kind === "resolved" ? saved.draft : null)
    const intent = (isStudioComposerContentIntentCacheTrusted(scopeKey) ? readStudioComposerContentIntent(draft?.contentIntent) : null)
      ?? contentIntentsByScopeRef.current.get(scopeKey) ?? globalThis.crypto.randomUUID()
    contentIntentsByScopeRef.current.set(scopeKey, intent)
    if (draft && draft.contentIntent !== intent) {
      const captured = { ...draft, contentIntent: intent }
      if (activeScopeKeyRef.current === scopeKey) composerDraftRef.current = captured
      // This cache-only correlation field never changes words, selection or
      // the native durable mirror. Failed persistence cannot consume content.
      try {
        writeStoredComposerRunDraftState(input.storageSubject, input.workspaceId, input.conversationId, captured)
        noteStudioComposerContentIntentWrite(scopeKey, true)
      } catch { noteStudioComposerContentIntentWrite(scopeKey, false) }
    }
    return { revision: intent, isContentCurrent: () => {
      const current = readStoredComposerRunDraftState(input.storageSubject, input.workspaceId, input.conversationId,
        buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace))
      const persisted = current?.kind === "resolved" ? readStudioComposerContentIntent(current.draft.contentIntent) : null
      return contentIntentsByScopeRef.current.get(scopeKey) === intent && (persisted ?? intent) === intent
    } }
  }

  /** Receipt recovery is an observation of this exact saved owner intent.
   * It cannot grant itself a newer epoch, overwrite typing, or revive a clear. */
  function restoreComposerDraftContent(body: string, expectedIntent: string): boolean {
    const current = captureComposerDraftSubmissionState()
    if (current.revision !== expectedIntent || !current.isContentCurrent()) return false
    const patch = { body, pendingAdmissionKey: undefined }
    const draft = readScopedComposerDraft()
    persistActiveComposerDraft(draft ? patchStudioChatComposerRunDraft({ draft, patch })
      : buildComposerDraftFromCurrentChat(patch), patch, expectedIntent)
    return true
  }

  function captureComposerDraftHydrationState() {
    const versions = mutationVersionsRef.current
    const content = versions.content
    const model = versions.model
    const isScopeCurrent = () => activeScopeKeyRef.current === scopeKey && mutationVersionsRef.current === versions
    return {
      isContentCurrent: () => isScopeCurrent() && versions.content === content,
      isModelCurrent: () => isScopeCurrent() && versions.model === model,
    }
  }

  function buildComposerDraftFromCurrentChat(
    patch: StudioChatComposerRunDraftPatch = {},
  ): StudioChatComposerRunDraft {
    const draftInputs = input.getDraftInputs()
    const base = readScopedComposerDraft() ?? buildStudioChatComposerRunDraft({
      ...(isCodevalancheAgentDefaultRunChoice(draftInputs.modelChoice) ? { modelChoice: draftInputs.modelChoice } : { modelId: draftInputs.modelId ?? "", modelChoice: draftInputs.modelChoice }),
      reasoningEffort: draftInputs.reasoningEffort,
      mode: draftInputs.mode,
      body: draftInputs.body,
      attachments: draftInputs.attachments,
      attachmentBatchId: draftInputs.attachmentBatchId || buildStudioChatAttachmentBatchId(),
      workspaceRevision: input.workspaceRevisionRef.current || buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
    })
    const live = patchStudioChatComposerRunDraft({ draft: base, patch: {
      body: draftInputs.body,
      attachments: draftInputs.attachments,
      attachmentBatchId: draftInputs.attachmentBatchId,
      ...(isCodevalancheAgentDefaultRunChoice(draftInputs.modelChoice) ? { modelChoice: draftInputs.modelChoice } : { modelId: draftInputs.modelId ?? "", modelChoice: draftInputs.modelChoice }),
      reasoningEffort: draftInputs.reasoningEffort,
      mode: draftInputs.mode,
    } })
    return patchStudioChatComposerRunDraft({ draft: live, patch })
  }

  function patchActiveComposerDraft(
    change: ActiveComposerDraftEdit,
  ) {
    const currentDraft = readScopedComposerDraft()
    // A late admission can only release files from an existing draft in its own conversation.
    const edit = typeof change === "function" ? (currentDraft && change(currentDraft)) : change
    if (!edit) return
    const patch = currentDraft ? clearAdmittedRetryAfterSelectionEdit(currentDraft, edit) : edit
    persistActiveComposerDraft(currentDraft
      ? patchStudioChatComposerRunDraft({ draft: currentDraft, patch })
      : buildComposerDraftFromCurrentChat(patch), patch)
  }

  /**
   * New task opened again. Its box starts from this draft even when New task is
   * already on screen: keeping the previous draft there gave the next message
   * the identity of the one already sent, and so the previous conversation.
   */
  function replaceNewTaskComposerDraft(next: StudioChatComposerRunDraft) {
    const newTaskScopeKey = draftScope(DRAFT_WORKSPACE_CONVERSATION_ID)
    const contentIntent = globalThis.crypto.randomUUID()
    const draft = { ...next, contentIntent }
    contentIntentsByScopeRef.current.set(newTaskScopeKey, contentIntent)
    if (activeScopeKeyRef.current === newTaskScopeKey) {
      composerDraftRef.current = draft
      mutationVersionsRef.current.content += 1
    }
    try {
      writeStoredComposerRunDraftState(input.storageSubject, input.workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID, draft)
      noteStudioComposerContentIntentWrite(newTaskScopeKey, true)
    } catch { noteStudioComposerContentIntentWrite(newTaskScopeKey, false) }
  }

  function patchStoredComposerDraft(
    conversationId: string,
    edit: StudioChatComposerRunDraftPatch,
  ) {
    if (conversationId === input.conversationId) {
      patchActiveComposerDraft(edit)
      return
    }
    const currentRevision = buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace)
    const stored = readStoredComposerRunDraftState(
      input.storageSubject,
      input.workspaceId,
      conversationId,
      currentRevision,
    )
    if (stored?.kind !== "resolved") return
    const patch = clearAdmittedRetryAfterSelectionEdit(stored.draft, edit)
    const storedScopeKey = draftScope(conversationId)
    let contentIntent: string | undefined
    if (["body", "references", "attachments", "attachmentBatchId", "mode", "pendingAdmissionKey", "executionContext"]
      .some(key => Object.prototype.hasOwnProperty.call(patch, key))) {
      const intent = globalThis.crypto.randomUUID()
      contentIntentsByScopeRef.current.set(storedScopeKey, intent)
      contentIntent = intent
    }
    const patched = stampStudioComposerDraftClear(patchStudioChatComposerRunDraft({ draft: stored.draft, patch: { ...patch, ...(contentIntent ? { ...afterPendingAdmissionDraftEdit(stored.draft, patch), contentIntent } : {}) } }), patch)
    try {
      writeStoredComposerRunDraftState(input.storageSubject, input.workspaceId, conversationId, patched)
      noteStudioComposerContentIntentWrite(storedScopeKey, true)
    } catch { noteStudioComposerContentIntentWrite(storedScopeKey, false) }
    mirrorComposerDraftToDurableStore(input.workspaceId, conversationId, patched, patch)
  }

  function writeMaterializedComposerDraft(workspaceId: string, conversationId: string, draft: StudioChatComposerRunDraft) {
    // A replayed create can return a thread the user has since opened and edited.
    // Leave its pending durable write alone as well as the local copy.
    const existing = readStoredComposerRunDraftState(input.storageSubject, workspaceId, conversationId, "")
    if (existing && (existing.kind !== "resolved" || existing.draft.body || existing.draft.attachments.length ||
      existing.draft.references?.length || existing.draft.executionContext || existing.draft.pendingAdmissionKey)) return "preserved" as const
    writeStudioComposerDraftStateDurably(input.storageSubject, workspaceId, conversationId, draft)
    if (workspaceId === input.workspaceId && draft.contentIntent) {
      contentIntentsByScopeRef.current.set(draftScope(conversationId), draft.contentIntent)
    }
  }

  // A new render may have hydrated a competing write, even another empty draft.
  function isMaterializedContentCurrent(conversationId: string, intent?: string) {
    return !!intent && contentIntentsByScopeRef.current.get(draftScope(conversationId)) === intent
  }

  /**
   * The new conversation inherits the original draft ID. Move only the last editor write, never a cleared,
   * queued, replaced or concurrently edited draft. The files come with it as the box shows them, one still
   * uploading included. When the conversation's box is taken they all stay in New task, as a draft of their
   * own that the next New task shows.
   */
  function takeMaterializedDraftEdit(edit: UnsentEdit, files: StudioChatPendingAttachment[] = []): "moved" | "left" | null {
    const read = (id: string) => {
      const stored = readStoredComposerRunDraftState(input.storageSubject, input.workspaceId, id, "")
      return stored?.kind === "resolved" ? stored.draft : null
    }
    // The same content as noted. A Send of it would have changed it: an admission key still here is the first message's.
    const readSource = () => {
      const draft = read(DRAFT_WORKSPACE_CONVERSATION_ID)
      return draft?.id === edit.id && draft.contentIntent === edit.contentIntent ? draft : null
    }
    const source = readSource()
    if (!source) return null
    const target = read(input.conversationId)
    // Its content unchanged since it was made: any file or reference it holds is the first message's own.
    if (target?.id !== edit.id || target.body || target.pendingAdmissionKey || target.contentIntent !== composerDraftRef.current?.contentIntent ||
      !isMaterializedContentCurrent(input.conversationId, target.contentIntent) ||
      (files.length > 0 && target.attachments.length > 0 && target.attachmentBatchId !== source.attachmentBatchId)) {
      replaceNewTaskComposerDraft({ ...source, id: buildStudioChatComposerDraftId(), body: edit.body, attachments: files,
        references: [...edit.references ?? []], copyOf: undefined, leftBehind: true,
        pendingAdmissionKey: undefined, pendingAdmissionReceipt: undefined, pendingAdmissionCreatedAt: undefined, retryAdmittedRunId: undefined })
      return "left"
    }
    // The server still counts the files taken out of the batch: the list goes where the batch goes.
    const taken = [source, target].flatMap((draft) => draft.removedAttachments?.batchId === source.attachmentBatchId ? draft.removedAttachments.ids : [])
    const removedAttachments = taken.length ? { batchId: source.attachmentBatchId, ids: [...new Set(taken)] } : undefined
    patchActiveComposerDraft({
      ...(edit.body.trim() ? { body: edit.body } : {}),
      ...(files.length ? { attachments: [...target.attachments, ...files], attachmentBatchId: source.attachmentBatchId, removedAttachments } : {}),
      ...(edit.references?.length ? { references: [...new Set([...target.references ?? [], ...edit.references])] } : {}),
    })
    const written = read(input.conversationId)
    if (written?.id === edit.id && written.contentIntent === composerDraftRef.current?.contentIntent && readSource()) {
      patchStoredComposerDraft(DRAFT_WORKSPACE_CONVERSATION_ID, { body: "", attachments: [], references: [], pendingAdmissionKey: undefined })
    }
    return "moved"
  }

  /** What an earlier New task had to leave in its box, for the one opening now. */
  function readLeftBehindNewTaskDraft() {
    const stored = readStoredComposerRunDraftState(input.storageSubject, input.workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID, "")
    return stored?.kind === "resolved" && stored.draft.leftBehind ? stored.draft : null
  }

  function getComposerDraftWorkspaceRevision(
    draft: StudioChatComposerRunDraft | null | undefined,
  ) {
    return normalizeWorkspaceRevisionToken(draft?.workspaceRevision) ||
      input.workspaceRevisionRef.current ||
      buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace)
  }

  function getActiveComposerDraftWorkspaceRevision() {
    return getComposerDraftWorkspaceRevision(composerDraftRef.current)
  }

  /** Answers with the uploaded files already taken out of the draft's batch: the next upload names them to the server. */
  function updateActiveComposerDraftAttachments(
    update: (attachments: StudioChatPendingAttachment[]) => StudioChatPendingAttachment[],
    expectedBatchId?: string,
    removed?: { batchId: string; id: string },
  ): readonly string[] {
    const scopedDraft = readScopedComposerDraft()
    if (expectedBatchId !== undefined && (!scopedDraft || scopedDraft.attachmentBatchId !== expectedBatchId)) return []
    const current = scopedDraft?.attachments ?? input.getDraftInputs().attachments
    const attachments = update(current)
    const known = scopedDraft?.removedAttachments
    const removedAttachments = removed && {
      batchId: removed.batchId,
      ids: [...new Set([...known?.batchId === removed.batchId ? known.ids : [], removed.id])],
    }
    patchActiveComposerDraft({
      // A chip already gone when its upload was answered: the message itself did not change.
      ...(removedAttachments && attachments === current ? {} : { attachments }),
      ...(removedAttachments ? { removedAttachments } : {}),
    })
    const draft = readScopedComposerDraft()
    return draft?.removedAttachments?.batchId === draft?.attachmentBatchId ? draft?.removedAttachments?.ids ?? [] : []
  }

  return {
    composerDraftRef,
    isComposerDraftScopeCurrent,
    readScopedComposerDraft,
    captureComposerDraftHydrationState,
    captureComposerDraftSubmissionState,
    takeMaterializedDraftEdit,
    readLeftBehindNewTaskDraft,
    writeMaterializedComposerDraft,
    isMaterializedContentCurrent,
    restoreComposerDraftContent,
    persistActiveComposerDraft,
    buildComposerDraftFromCurrentChat,
    patchActiveComposerDraft,
    patchStoredComposerDraft,
    replaceNewTaskComposerDraft,
    getComposerDraftWorkspaceRevision,
    getActiveComposerDraftWorkspaceRevision,
    updateActiveComposerDraftAttachments,
  }
}
