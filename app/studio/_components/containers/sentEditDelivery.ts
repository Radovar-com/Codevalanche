"use client"

import { useLayoutEffect, useRef } from "react"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { changeAgentTurnJournal, readAgentTurnJournal } from "../agentTurnJournalClient"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "../codevalancheStudioWorkspaceFilesEvent"
import { hasCurrentCodevalancheStudioNativePermission } from "../codevalancheStudioComposerSubmitGate"
import { buildStudioChatPromptDraftId } from "./studioComposerDraftStorage"
import type { StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage"
import type { SentEditSurface } from "./SentMessageEditProvider"
import { undoSentEditTurns, type SentEditTurn } from "./sentMessageEdit"

type SentEditPending = {
  identity: string
  workspace: string
  source: string
  destination: string
  seed: StudioChatComposerRunDraft
  turns: SentEditTurn[]
  openedBy: { readonly current: SentEditSurface | null } | null
}

// Only the draft survives restart. Permission to send or undo cannot be
// reconstructed from a URL, a saved draft, or a later visit to the branch.
let pending: SentEditPending | null = null
export function armSentEdit(surface: SentEditSurface, destination: string, seed: StudioChatComposerRunDraft,
  turns: SentEditTurn[], navigate: () => void) {
  const request: SentEditPending = {identity:surface.session.modelAuthorityIdentity, workspace:surface.input.selectedWorkspace.id,
    source:surface.input.conversationId, destination, seed, turns, openedBy:null}
  pending = request
  try {
    navigate()
    setTimeout(() => { if (pending === request) pending = null },30_000)
  } catch (error) {
    pending = null
    throw error
  }
}

function sameDraft({session,draft,access}: SentEditSurface, {seed}: Pick<SentEditPending, "seed">) {
  const active = draft.composerDraftRef.current
  const files = session.chat.pendingChatAttachments
  const choice = access.selectedRunModelChoice
  const expected = seed.modelChoice
  return !!active && active.id === seed.id && active.body === seed.body && session.chat.agentPrompt === seed.body
    && (!session.chatInputRef.current || session.chatInputRef.current.value === seed.body)
    && files.length === seed.attachments.length && !active.references?.length && !active.executionContext
    && files.every((file,i)=>file.status === "ready" && file.id === seed.attachments[i]?.id && file.batchId === seed.attachmentBatchId)
    && choice && expected && choice.connectionId === expected.connectionId && choice.driverId === expected.driverId
    && choice.harnessId === expected.harnessId && choice.harnessConnectionId === expected.harnessConnectionId
    && choice.modelId === expected.modelId && JSON.stringify(choice.options) === JSON.stringify(expected.options)
}

export function useDeliverSentEdit(surface: SentEditSurface, ready: boolean) {
  const live = useRef<SentEditSurface | null>(null)
  useLayoutEffect(() => {
    live.current = ready ? surface : null
    const request = pending
    if (request && !surface.input.sideChatModelSource && !surface.input.preserveConversationModelChoice) {
      const {session,input} = surface
      // StrictMode replays the effect with the same ref. Reopening the branch
      // after unmount creates a different ref even if the draft is unchanged.
      if (request.identity !== session.modelAuthorityIdentity || request.workspace !== input.selectedWorkspace.id
        || (request.openedBy && request.openedBy !== live)
        || (input.conversationId !== request.destination && (request.openedBy || input.conversationId !== request.source))) pending = null
      else if (input.conversationId === request.destination) {
        request.openedBy = live
        if (ready && sameDraft(surface,request)) {
          // A StrictMode replay or a second committed render can never take the same send twice.
          queueMicrotask(() => {
            if (pending !== request || !live.current || !sameDraft(live.current,request)) return
            pending = null
            const current = live.current
            const failed = () => {
              if (live.current?.input.conversationId === request.destination) current.input.setError(t("studio.sentEdit.failed"))
            }
            void deliver(current,request,()=>live.current).then(ok=>{ if (!ok) failed() }).catch(failed)
          })
        }
      }
    }
    return () => { live.current = null }
  })
}

export function retrySentEdit(surface: SentEditSurface, seed: StudioChatComposerRunDraft, runId: string,
  read: () => SentEditSurface | null) {
  return deliver(surface, {workspace:surface.input.selectedWorkspace.id,destination:surface.input.conversationId,
    seed,turns:[]}, read, runId)
}

async function deliver(surface: SentEditSurface, request: Pick<SentEditPending, "seed" | "destination" | "workspace" | "turns">,
  read: () => SentEditSurface | null, retryRunId?: string) {
  const {seed,workspace,destination} = request
  const ticket = surface.access.captureCurrentModelAuthorityTicket()
  if (!ticket || await surface.access.nativePermissionAdmission.wait() !== "admitted") return false
  const current = () => {
    const next = read()
    return !!next && next.input.conversationId === destination && next.input.selectedWorkspace.id === workspace
      && next.access.isModelAuthorityTicketCurrent(ticket) && !next.run.readWorkingRun("submit").isRunning
      && !next.session.isSubmittingRef.current.get(next.session.activeConversationKey)?.admissionToken
      && (retryRunId ? !next.session.chat.queuedPrompts.length : !!sameDraft(next,request))
  }
  if (!current()) return false
  const permission = surface.access.readNativePermissionForSubmit()
  const isPermissionPolicyCurrent = () => hasCurrentCodevalancheStudioNativePermission({
    harnessId:seed.modelChoice?.harnessId, permission, policyReady:surface.access.permissionDiscovery.isPolicyCurrent(),
  })
  if (!isPermissionPolicyCurrent()) return false
  const intent = surface.draft.captureComposerDraftSubmissionState()
  const owns = () => current() && intent.isContentCurrent() && isPermissionPolicyCurrent()
  if (request.turns.length) {
    for (const turn of request.turns) {
      if (!owns()) return false
      if (turn.unavailable) continue
      const journal = await readAgentTurnJournal(workspace,turn.runId).catch(()=>null)
      if (!journal || !("changes" in journal) || journal.status !== "complete" || journal.needsRestore) turn.unavailable = true
      else turn.paths = journal.changes.map(change=>change.path)
      if (!turn.paths.length) {
        turn.unavailable = true
        turn.paths = [t("studio.turnJournal.unavailable")]
      }
    }
    const kept = await undoSentEditTurns(true,request.turns,owns,async runId => {
      const result = await changeAgentTurnJournal(workspace,runId,"undo")
      if (result.ok) dispatchCodevalancheStudioWorkspaceFilesChanged(workspace)
      return result
    })
    if (kept.length && current()) {
      surface.session.setStudioFeedbackToast({kind:"error",message:t("studio.sentEdit.kept",{files:kept.join(", ")})})
    }
  }
  if (!owns()) return false
  return surface.delivery.submitDraftAfterPermission({
    draft:{...seed,id:buildStudioChatPromptDraftId(),conversationId:destination,nativePermission:permission,
      // The normal lifecycle replaces the failed pair only after the new answer is safely persisted.
      ...(retryRunId ? {replaceRunId:retryRunId, retryOfRunId:retryRunId} : {})},
    submittedModelId:seed.modelId, submittedModel:seed.modelId ? surface.access.selectedChatModel : null, modelAuthorityTicket:ticket,
    isPermissionPolicyCurrent,
  })
}
