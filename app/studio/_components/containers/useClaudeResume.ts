"use client"

import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { isCodevalancheAgentDefaultRunChoice } from "@/lib/ai/codevalancheProviderContracts"
import { requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheCreateWorkspaceConversationRequest } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { markLocalFallback } from "../../../../lib/client-runtime/codevalancheLocalFallback.ts"
import { claudeResumeAnchor, claudeResumeReading, type ClaudeResumeOffer } from "../claudeResume"
import { resolveCodevalancheRetainedContextOccupancy, selectBoundContextOccupancy } from "../contextWindowUsage"
import type { SentEditSurface } from "./SentMessageEditProvider"
import { buildStudioConversationHref } from "./agentChatContainerHelpers"
import { buildAgentChatRunChoiceSelection } from "./agentChatNativeDefaultSelection"
import { armSentEdit } from "./sentEditDelivery"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import { buildStudioChatPromptDraftId, readStoredComposerRunDraftState, writeStoredComposerRunDraftState } from "./studioComposerDraftStorage"
import { buildStudioChatComposerRunDraft } from "./studioComposerRunDraftModel"

// Only remember that the choice was used. Never persist an authorization to send.
const handled = new Set<string>()
function remember(key: string) {
  handled.add(key)
  try { window.localStorage.setItem(key, "1") } catch { markLocalFallback("draft.selection") }
}
function answered(key: string) {
  if (handled.has(key)) return true
  try { return window.localStorage.getItem(key) === "1" } catch { return false }
}

function eligible({ input, session, access, draft, run }: SentEditSurface) {
  const {chat} = session
  const context = draft.composerDraftRef.current?.executionContext
  return input.conversationId && !input.readOnlyReason && !input.sideChatModelSource && !input.preserveConversationModelChoice
    && session.isActiveConversationChatStateCurrent && !session.submissionPresentation && !session.chatLifecycleAction
    && !chat.pendingChatAttachments.length && !chat.composerReferences.length && !chat.queuedPrompts.length
    && !context?.environment && !context?.additionalFolderPaths.length && !chat.pendingPrompt && !chat.isRunningAgent
    && !chat.chatModelsReadOnlyPresentation && chat.chatModelsStatus !== "loading" && !access.activeGoal
    && access.selectedRunModelChoice?.harnessId === "claude-code" && access.hasCurrentModelAuthority()
    && !run.uiStateOverride && !run.agentChatRunActivity.isRunning && !run.pendingRunHandoff
    && run.desktopAgentContextOccupancy?.status !== "live" && !input.historyIncomplete
}

// The meter can retain A when B has no measurement. A resume must still
// match the last answer, including while its replacement is being rendered.
function measuredRunId(run: SentEditSurface["run"]) {
  const snapshot = run.desktopAgentContextOccupancy
  const projected = run.desktopAgentProjection?.runId
  if (snapshot && projected && snapshot.runId !== projected) return null
  return snapshot ? snapshot.runId : projected
}

function currentSource(surface: SentEditSurface, runId: string) {
  const projected = surface.run.readDesktopAgentProjection()?.runId
  const entries = surface.input.conversation?.entries
  return (!projected || projected === runId) && measuredRunId(surface.run) === runId
    && !!entries && claudeResumeAnchor(entries)?.runId === runId
}

async function openWithHistory(source: SentEditSurface, read: () => SentEditSurface | null, prompt: string, runId: string) {
  const {input,session,access,draft} = source
  const workspaceId = input.selectedWorkspace.id
  const entries = input.conversation?.entries
  const choice = access.selectedRunModelChoice
  const ticket = access.captureCurrentModelAuthorityTicket()
  if (!ticket || !choice || !entries) return false
  const intent = draft.captureComposerDraftSubmissionState()
  const current = () => {
    const now = read()
    return !!now && eligible(now) && currentSource(now,runId) && now.access.isModelAuthorityTicketCurrent(ticket)
      && now.session.modelAuthorityIdentity === session.modelAuthorityIdentity
      && now.input.selectedWorkspace.id === workspaceId && now.input.conversationId === input.conversationId
      && now.input.conversation?.entries === entries && now.session.chat.agentPrompt === prompt
      && now.session.chatInputRef.current?.value === prompt && intent.isContentCurrent()
      && !now.run.readWorkingRun("submit").isRunning && !now.run.readPendingHandoffRunId()
      && !now.session.isSubmittingRef.current.get(now.session.activeConversationKey)?.admissionToken
      && JSON.stringify(now.access.selectedRunModelChoice) === JSON.stringify(choice)
  }
  if (!current()) return false
  const anchor = claudeResumeAnchor(entries)
  if (anchor?.runId !== runId) return false
  const seed = buildStudioChatComposerRunDraft({
    ...buildAgentChatRunChoiceSelection(choice,session.chat.selectedChatModelId),
    body:prompt, attachments:[], attachmentBatchId:buildStudioChatAttachmentBatchId(),
    reasoningEffort:access.selectedChatModelIntelligence, mode:"chat",
    workspaceRevision:draft.getActiveComposerDraftWorkspaceRevision(),
  })
  const {path,method} = codevalancheCreateWorkspaceConversationRequest(workspaceId)
  const response = await requestCodevalancheRoute(path,{
    method, headers:{"Content-Type":"application/json"},
    body:JSON.stringify({idempotencyKey:buildStudioChatPromptDraftId(),initialPrompt:prompt,
      resumeFromConversationId:input.conversationId,resumeFromMessageId:anchor.messageId,
      modelPreference:{modelChoice:choice,reasoningEffort:seed.reasoningEffort}}),
  })
  if (!response.ok) return false
  const payload = await response.json()
  const created = payload?.conversation
  const target = created?.id
  // An older engine may ignore the two optional fields. Never send without
  // an acknowledgement of this exact source and its last visible answer.
  if (payload?.ok !== true || typeof target !== "string" || !target.startsWith("cwc_resume_")
    || created.workspaceId !== workspaceId || created.forkedFromConversationId !== input.conversationId
    || created.forkedFromMessageId !== anchor.messageId || created.forkedFromRunId !== anchor.runId
    || target === input.conversationId || !current()) return false
  const subject = input.composerDraftStorageSubject
  writeStoredComposerRunDraftState(subject,workspaceId,target,seed)
  const stored = readStoredComposerRunDraftState(subject,workspaceId,target,seed.workspaceRevision)
  if (stored?.kind !== "resolved" || stored.draft.id !== seed.id || stored.draft.body !== prompt || !current()) return false
  // The destination rechecks draft, account, model, permission and admission.
  // This is a fresh session. The source supplies history, never a session or an undo.
  armSentEdit(source,target,seed,[],()=>session.router.push(buildStudioConversationHref(workspaceId,target)))
  return true
}

export function useClaudeResume(surface: SentEditSurface): ClaudeResumeOffer | null {
  const {input,session,access,run} = surface
  const {chat} = session
  const key = "codevalanche.claude.resume:" + JSON.stringify([session.modelAuthorityIdentity,input.selectedWorkspace.id,input.conversationId])
  const live = useRef<SentEditSurface | null>(null)
  useLayoutEffect(() => { live.current = surface; return () => { live.current = null } })
  const locked = useRef<string | null>(null)
  const [picked,setPicked] = useState<{key:string; mode:ClaudeResumeOffer["selected"]; phase:ClaudeResumeOffer["phase"]} | null>(null)
  const restored = useMemo(() => answered(key),[key])
  const entries = input.conversation?.entries
  const runId = measuredRunId(run)
  const reading = useMemo(() => {
    if (!entries || !runId || claudeResumeAnchor(entries)?.runId !== runId || access.selectedRunModelChoice?.harnessId !== "claude-code") return null
    const contextOccupancy = resolveCodevalancheRetainedContextOccupancy({
      projection:run.desktopAgentProjection, snapshotOccupancy:run.desktopAgentContextOccupancy?.occupancy,
    })
    const bound = selectBoundContextOccupancy({
      contextOccupancy, selectedModelChoice:access.selectedRunModelChoice,
      selectedModelId:isCodevalancheAgentDefaultRunChoice(access.selectedRunModelChoice) ? "" : chat.selectedChatModelId ?? "",
    })
    return claudeResumeReading(bound,entries,Date.now())
  }, [access.selectedRunModelChoice, chat.selectedChatModelId, entries, runId, run.desktopAgentContextOccupancy, run.desktopAgentProjection])
  if (!reading || !runId || restored || handled.has(key) || !eligible(surface) || !chat.agentPrompt.trim()
    || chat.agentPrompt.trimStart().startsWith("/") || chat.localEntries.length) return null
  const selected = picked?.key === key ? picked.mode : "summary"
  return {
    selected, reading, phase:picked?.key === key ? picked.phase : "ready",
    choose(mode) {
      if (!locked.current) setPicked({key,mode,phase:"ready"})
    },
    intercept(text) {
      const now = live.current
      if (locked.current || text !== chat.agentPrompt || !now || !eligible(now)
        || now.input.conversation?.entries !== entries || !currentSource(now,runId)) return true
      if (selected === "full") {
        remember(key)
        setPicked(null)
        return false
      }
      locked.current = key
      setPicked({key,mode:selected,phase:"starting"})
      void openWithHistory(surface,()=>live.current,text,runId).catch(()=>false).then(ok=>{
        locked.current = null
        if (ok) remember(key)
        if (live.current) setPicked(ok ? null : {key,mode:selected,phase:"failed"})
      })
      return true
    },
  }
}
