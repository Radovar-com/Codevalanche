"use client"
import { removeComposerSecrets } from "../composerSecretText"

import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react"
import { requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { agentMessageRoutes } from "../../../../lib/generated/contracts/agent-message/index.ts"
import { codevalancheForkWorkspaceConversationRequest } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { readAgentTurnJournal, summarizeTurn, type TurnSummary } from "../agentTurnJournalClient.ts"
import { SentEditContext } from "../SentMessageEditor"
import { ResumeOriginContext } from "../claudeResume"
import type { AgentChatContainerProps } from "./agentChatContainerProps"
import type { useAgentChatDelivery } from "./useAgentChatDelivery"
import type { useAgentChatDraftAttachments } from "./useAgentChatDraftAttachments"
import type { useAgentChatModelAccess } from "./useAgentChatModelAccess"
import type { useAgentChatRunStream } from "./useAgentChatRunStream"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"
import { buildBranchConversationTitle, buildStudioConversationHref } from "./agentChatContainerHelpers"
import { buildAgentChatRunChoiceSelection, isAgentChatSelectedRunChoiceAvailable } from "./agentChatNativeDefaultSelection"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import { readStoredComposerRunDraftState, writeStoredComposerRunDraftState } from "./studioComposerDraftStorage"
import { buildStudioChatComposerRunDraft } from "./studioComposerRunDraftModel"
import { acceptSentEditBranch, availableSentEdits, failedBeforeAgentWork, matchesSentEditAnchor, type SentEditCut, type SentEditTurn } from "./sentMessageEdit"
import { armSentEdit, retrySentEdit, useDeliverSentEdit } from "./sentEditDelivery"

export type SentEditSurface = {
  input: AgentChatContainerProps
  session: ReturnType<typeof useAgentChatSessionState>
  access: ReturnType<typeof useAgentChatModelAccess>
  run: ReturnType<typeof useAgentChatRunStream>
  draft: ReturnType<typeof useAgentChatDraftAttachments>
  delivery: ReturnType<typeof useAgentChatDelivery>
}

function enabled({input,session,run,access}: SentEditSurface) {
  const {chat} = session
  const choice = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice
  if (input.readOnlyReason || input.preserveConversationModelChoice || input.sideChatModelSource || run.uiStateOverride
    || chat.chatModelsReadOnlyPresentation || chat.chatModelsStatus === "loading" || !session.isActiveConversationChatStateCurrent
    || run.agentChatRunActivity.isRunning || session.submissionPresentation || chat.pendingPrompt || session.chatLifecycleAction
    || !access.selectedRunModelChoice || !access.hasCurrentModelAuthority()) return false
  return choice ? isAgentChatSelectedRunChoiceAvailable({
    choice, inventory: chat.chatConfiguredConnectionInventory, resolved: access.resolvedModelSelection,
    options: access.accountAdjustedChatModelOptions, connections: chat.chatModelConnections,
  }) : access.resolvedModelSelection.runnable
}

async function readRun(runId: string, signal?: AbortSignal): Promise<unknown> {
  const response = await requestCodevalancheRoute(agentMessageRoutes["runs.read"].path(runId),{signal,cache:"no-store"})
  if (!response.ok) return null
  const payload = await response.json()
  return payload?.ok === true && payload.runId === runId ? payload.state : null
}

async function retrySafe(cut: SentEditCut, signal?: AbortSignal) {
  const runId = cut.retryCandidate
  if (!runId || !failedBeforeAgentWork(cut, await readRun(runId, signal))) return false
  // Absence of a journal alone is never proof. Check the verified pre-launch
  // failure against the file journal too, including overlap and restore flags.
  const turn = await readAgentTurnJournal(cut.scope.workspaceId,runId,undefined,signal,"summary")
  const summary = turn && summarizeTurn(turn)
  return !summary || (summary.status === "complete" && !summary.total && !summary.needsRestore
    && !summary.kept && !summary.undoBlockedByOverlap && !summary.undoUnavailable && !summary.commandsWithoutUndo)
}

async function readChanges(cut: SentEditCut, signal: AbortSignal) {
  const runs = new Map<string, string[]>()
  for (const row of cut.entries.slice(cut.index).reverse()) {
    if (!row.relatedId || row.origin?.taskId !== cut.scope.conversationId || !row.id.startsWith("message:desktop-run-")) continue
    const paths = runs.get(row.relatedId) ?? []
    paths.push(...row.changedPaths)
    runs.set(row.relatedId,paths)
  }
  const changes: SentEditTurn[] = []
  let throughLastChange = 0
  for (const [runId, paths] of runs) {
    signal.throwIfAborted()
    let turn: TurnSummary | null = null
    try {
      const result = await readAgentTurnJournal(cut.scope.workspaceId,runId,undefined,signal,"summary")
      turn = result && summarizeTurn(result)
    } catch {
      signal.throwIfAborted()
    }
    if (turn?.status === "undone" && !turn.partial && !turn.kept && !turn.needsRestore) continue
    const blocked = turn?.undoUnavailable || turn?.commandsWithoutUndo || turn?.undoBlockedByOverlap
    const known = paths.length || turn?.total || turn?.kept?.total || blocked
    const complete = turn?.status === "complete" && !turn.needsRestore && !turn.kept && !blocked
    if (complete && !known) continue
    if (complete && turn?.total) {
      changes.push({runId, paths})
    } else {
      const held = turn?.kept?.files.length ? turn.kept.files : paths
      changes.push({runId, paths: held.length ? held : [t("studio.turnJournal.unavailable")], unavailable:true})
    }
    if (known) throughLastChange = changes.length
  }
  // An unknown turn is a barrier before an older change, never by itself
  // a reason to offer Undo on a conversation with no evidence of file edits.
  return changes.slice(0, throughLastChange)
}

export function SentMessageEditProvider(props: SentEditSurface & {children: ReactNode}) {
  const {input,session,access} = props
  const latest = useRef<SentEditSurface | null>(null)
  useLayoutEffect(() => { latest.current = props; return () => { latest.current = null } })
  const locked = useRef(false)
  const workspaceId = input.selectedWorkspace.id
  const conversationId = input.conversationId
  const entries = input.conversation?.entries
  const older = Boolean(input.historyIncomplete || input.historyOlderRemaining || input.conversation?.entriesTruncated)
  const selection = JSON.stringify([session.modelAuthorityIdentity,access.selectedRunModelChoice])
  const harnessId = access.selectedRunModelChoice?.harnessId ?? null
  const ready = enabled(props)
  useDeliverSentEdit(props,ready)
  const services = useMemo(() => {
    if (!entries || !ready) return null
    const cuts = availableSentEdits({workspaceId,conversationId,older,harnessId,running:false},entries)
    if (!cuts.size) return null
    const value: NonNullable<React.ContextType<typeof SentEditContext>> = {
      selection, cuts, changes:readChanges,
      async available(cut,signal) {
        const choice = latest.current?.access.selectedRunModelChoice
        if (!choice) return null
        if (cut.retryCandidate && await retrySafe(cut,signal).catch(() => false)) return "retry"
        if (!cut.previous) return "branch"
        const runId = cut.previous.relatedId
        return runId && matchesSentEditAnchor(cut,choice,await readRun(runId,signal)) ? "branch" : null
      },
      async send(cut,body,attachments,turns,mode) {
        const surface = latest.current
        const ticket = surface?.access.captureCurrentModelAuthorityTicket()
        const choice = surface?.access.selectedRunModelChoice
        if (!surface || !ticket || !choice || locked.current) return false
        const current = () => {
          const now = latest.current
          return !!now && enabled(now) && now.access.isModelAuthorityTicketCurrent(ticket)
            && now.input.conversationId === conversationId && now.input.selectedWorkspace.id === workspaceId
            && JSON.stringify([now.session.modelAuthorityIdentity,now.access.selectedRunModelChoice]) === selection
            && !now.run.readWorkingRun("submit").isRunning && !now.run.readPendingHandoffRunId()
            && !now.session.isSubmittingRef.current.get(now.session.activeConversationKey)?.admissionToken
            && now.input.conversation?.entries === entries
        }
        if (!current()) return false
        locked.current = true
        try {
          const seed = buildStudioChatComposerRunDraft({
            ...buildAgentChatRunChoiceSelection(choice,surface.session.chat.selectedChatModelId),
            body,attachments,attachmentBatchId:attachments[0]?.batchId ?? buildStudioChatAttachmentBatchId(),
            reasoningEffort:surface.access.selectedChatModelIntelligence,mode:"chat",
            workspaceRevision:surface.draft.getActiveComposerDraftWorkspaceRevision(),
          })
          if (mode === "retry") {
            if (!cut.retryCandidate || turns.length || !await retrySafe(cut) || !current()) return false
            return await retrySentEdit(surface,seed,cut.retryCandidate,()=>current() ? latest.current : null)
          }
          const {path,method} = codevalancheForkWorkspaceConversationRequest(workspaceId,conversationId)
          const response = await requestCodevalancheRoute(path,{method,headers:{"Content-Type":"application/json"},
            body:JSON.stringify({title:buildBranchConversationTitle(removeComposerSecrets(body)),sourceMessageId:cut.row.id,beforeSourceMessage:true})})
          if (!response.ok) return false
          const fork = acceptSentEditBranch(cut,(await response.json())?.conversation)
          if (!fork || !current()) return false
          const subject = surface.input.composerDraftStorageSubject
          writeStoredComposerRunDraftState(subject,workspaceId,fork,seed)
          const stored = readStoredComposerRunDraftState(subject,workspaceId,fork,seed.workspaceRevision)
          if (stored?.kind !== "resolved" || stored.draft.id !== seed.id || !current()) return false
          armSentEdit(surface,fork,seed,turns,()=>surface.session.router.push(buildStudioConversationHref(workspaceId,fork)))
          return true
        } finally { locked.current = false }
      },
    }
    return value
  }, [selection, entries, ready, workspaceId, conversationId, older, harnessId])
  const origin = input.conversation?.resumeOrigin
  const firstEntryId = origin && (origin.firstEntryId ?? session.chat.localEntries.find(row => row.role === "user")?.id)
  const source = origin?.sourceConversationId
  const resume = useMemo(() =>
    firstEntryId && source && source !== conversationId && origin?.conversationId === conversationId
      && input.conversation?.workspaceId === workspaceId
      ? {conversationId,firstEntryId,href:buildStudioConversationHref(workspaceId,source)} : null,
  [firstEntryId,source,conversationId,origin?.conversationId,input.conversation?.workspaceId,workspaceId])
  return <SentEditContext.Provider value={services}>
    <ResumeOriginContext.Provider value={resume}>{props.children}</ResumeOriginContext.Provider>
  </SentEditContext.Provider>
}
