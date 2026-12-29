"use client"

import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react"
import { scheduleCancellableBrowserTimeout } from "@/lib/ui/browserTimer"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { SuggestedTaskContext, type SuggestedTaskActions } from "../CodevalancheSuggestedTasks"
import { isCodevalancheAppOwnFolder } from "../codevalancheStudioAppOwnFolder"
import { hasCurrentCodevalancheStudioNativePermission } from "../codevalancheStudioComposerSubmitGate"
import { canCreateWorktree, isSameCheckout, resolveNewWorktreeBranchName } from "../codevalancheStudioEnvironmentPickerModel"
import { getCodevalancheStudioWorkspaceBranches } from "../codevalancheStudioSidebarCardData"
import { buildStudioConversationHref } from "./agentChatContainerHelpers"
import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheCreateWorkspaceConversationRequest } from "@/lib/generated/contracts/workspace-routes/index"
import { markTaskChat, type TaskAttempt } from "../suggestedTaskState"
import { SuggestedTaskProgress } from "../SuggestedTaskProgress"
import { buildAgentChatRunChoiceSelection, isAgentChatSelectedRunChoiceAvailable } from "./agentChatNativeDefaultSelection"
import { readAgentChatPersonStops } from "./agentChatReturnedFollowUp"
import { buildAgentChatLifecycleEntryIds } from "./agentChatRunLifecycleEntries"
import { buildAgentChatSubmitDraftPlan } from "./agentChatSubmitDraftPlan"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import { buildStudioChatPromptDraftId, readStoredComposerRunDraftState, writeStoredComposerRunDraftState } from "./studioComposerDraftStorage"
import { buildStudioChatComposerRunDraft } from "./studioComposerRunDraftModel"
import type { StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage"
import type { SentEditSurface as Surface } from "./SentMessageEditProvider"

function enabled({input,session,run,access}: Surface) {
  const {chat} = session
  const choice = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice
  if (input.readOnlyReason || input.preserveConversationModelChoice || input.sideChatModelSource || run.uiStateOverride
    || chat.chatModelsReadOnlyPresentation || chat.chatModelsStatus === "loading" || !session.isActiveConversationChatStateCurrent
    || session.submissionPresentation || session.chatLifecycleAction || !access.selectedRunModelChoice || !access.hasCurrentModelAuthority()) return false
  return choice ? isAgentChatSelectedRunChoiceAvailable({
    choice, inventory: chat.chatConfiguredConnectionInventory, resolved: access.resolvedModelSelection,
    options: access.accountAdjustedChatModelOptions, connections: chat.chatModelConnections,
  }) : access.resolvedModelSelection.runnable
}

function busy({run,session}: Surface) {
  return run.readWorkingRun("submit").isRunning || run.agentChatRunActivity.isRunning || !!run.readPendingHandoffRunId() || !!session.chat.pendingPrompt
}

async function separateCheckout({input}: Surface): Promise<StudioChatComposerRunDraft["executionContext"] | null> {
  const {id,gitInitialized,rootDir} = input.selectedWorkspace
  if (!gitInitialized || !rootDir || isCodevalancheAppOwnFolder(rootDir)) return
  const readModel = await getCodevalancheStudioWorkspaceBranches(id,rootDir)?.read()
  if (!readModel) return null
  const source = readModel.worktrees.find(tree => isSameCheckout(tree.path,rootDir))
  if (!source) return null
  if (!canCreateWorktree(source)) return
  const branch = resolveNewWorktreeBranchName({base:readModel.current,readModel})
  return {additionalFolderPaths:[],environment:{kind:"new-worktree",branch,startPoint:source.headOid || readModel.current || "HEAD"}}
}

// Only the draft survives a refresh. Send once in the exact new chat, with
// the permission selected there and only if the draft has not been edited.
type Handoff = {attempt:TaskAttempt; workspaceId:string; identity:string; source:string; target:string; seed:StudioChatComposerRunDraft; owner?: symbol}
let pending: Handoff | null = null

// The renderer can accept a draft before native admission. Bind the real run
// immediately if the live transcript has it, or a late refusal by draft ID.
// On another boot the source row instead reconciles with the native receipt.
const watching = new Map<string,{attempt: TaskAttempt; draftId: string; created: boolean}>()
function observeAdmission(scope: string, {session}: Surface) {
  const watch = watching.get(scope)
  if (!watch || !session.isActiveConversationChatStateCurrent) return
  const {attempt,draftId} = watch
  const {userEntryId} = buildAgentChatLifecycleEntryIds({prefix:"desktop",draftId})
  const runId = session.chat.localEntries?.find(entry=>entry.role === "user" && entry.id === userEntryId)?.runId
  if (!runId && session.failedSendRetryMarkersRef.current.peek(session.activeConversationKey) !== draftId) return
  watching.delete(scope)
  if (!runId && watch.created) markTaskChat(scope,false)
  attempt.observe(draftId,runId || null)
}

function abandon(request: Handoff) {
  if (pending !== request) return
  pending = null
  request.attempt.refused()
}

function matches({input,session,draft,access}: Surface, {seed,target,identity,workspaceId}: Handoff) {
  if (session.modelAuthorityIdentity !== identity || input.selectedWorkspace.id !== workspaceId || input.conversationId !== target) return false
  const current = draft.composerDraftRef.current
  const choice = access.selectedRunModelChoice
  const env = current?.executionContext?.environment
  const expected = seed.executionContext?.environment
  const sameCheckout = expected ? expected.kind === "new-worktree" && env?.kind === "new-worktree"
    && expected.branch === env.branch && expected.startPoint === env.startPoint : !env
  return current?.id === seed.id && current.body === seed.body && session.chat.agentPrompt === seed.body
    && (!session.chatInputRef.current || session.chatInputRef.current.value === seed.body)
    && !current.references?.length && !session.chat.composerReferences.length && !session.chat.pendingChatAttachments.length
    && sameCheckout && !current.executionContext?.additionalFolderPaths.length
    && choice && seed.modelChoice && choice.driverId === seed.modelChoice.driverId && choice.connectionId === seed.modelChoice.connectionId
    && choice.harnessId === seed.modelChoice.harnessId && choice.modelId === seed.modelChoice.modelId
    && choice.harnessConnectionId === seed.modelChoice.harnessConnectionId
    && JSON.stringify(choice.options) === JSON.stringify(seed.modelChoice.options)
}

type ReadTaskSurface = () => Surface | null

async function deliver(read: ReadTaskSurface, body: string, attempt: TaskAttempt, handoff?: Handoff): Promise<boolean> {
  const source = read()
  const ticket = source?.access.captureCurrentModelAuthorityTicket()
  if (!source || !ticket || !enabled(source)) return false
  const stops = readAgentChatPersonStops(source.session.activeConversationKey)
  if (await source.access.nativePermissionAdmission.wait() !== "admitted") return false
  const now = read()
  if (!now || !enabled(now) || !now.access.isModelAuthorityTicketCurrent(ticket)
    || now.session.modelAuthorityIdentity !== source.session.modelAuthorityIdentity
    || now.session.activeConversationKey !== source.session.activeConversationKey
    || readAgentChatPersonStops(now.session.activeConversationKey) !== stops) return false
  const {input,session,access,delivery,draft} = now
  const {chat} = session
  const permission = access.readNativePermissionForSubmit()
  const isPermissionPolicyCurrent = () => hasCurrentCodevalancheStudioNativePermission({
    harnessId:access.selectedRunModelChoice?.harnessId, permission, policyReady:access.permissionDiscovery.isPolicyCurrent(),
  })
  if (!isPermissionPolicyCurrent()) return false
  const running = busy(now)
  const executionContext = handoff ? handoff.seed.executionContext : draft.composerDraftRef.current?.executionContext
  if (handoff && (!matches(now,handoff) || running || chat.queuedPrompts.length)) return false
  if (running || chat.queuedPrompts.length) {
    return await delivery.queueFollowUpPrompt(running ? "run_live" : "queue_not_empty",body,null,new Date().toISOString(),
      executionContext,undefined,permission,undefined,[],undefined,{stopsAtSend:stops,draftId:buildStudioChatPromptDraftId(),references:[]}) === "accepted"
  }
  const plan = buildAgentChatSubmitDraftPlan({
    chat:{...chat,agentPrompt:body,pendingChatAttachments:[],isRunningAgent:false},
    conversationId:input.conversationId, executionContext, nativePermission:permission,
    selectedChatModel:access.selectedChatModel, selectedModelChoice:access.selectedRunModelChoice ?? undefined,
    selectedChatModelIntelligence:access.selectedChatModelIntelligence,
    activeWorkspaceRevision:draft.getActiveComposerDraftWorkspaceRevision(),
    desktopModeEnabled:readCodevalancheDesktopModeFromGlobal().enabled, buildDraftId:buildStudioChatPromptDraftId, now:()=>new Date().toISOString(),
  })
  if (plan.kind !== "ready") return false
  attempt.submitting(plan.draft.id)
  const accepted = await delivery.submitDraftAfterPermission({...plan,modelAuthorityTicket:ticket,isPermissionPolicyCurrent})
  if (accepted) {
    const scope = JSON.stringify([session.modelAuthorityIdentity,input.conversationId])
    if (handoff) {
      markTaskChat(scope)
      attempt.sent(plan.draft.id)
    } else attempt.startedHere(plan.draft.id)
    watching.set(scope,{attempt,draftId:plan.draft.id,created:!!handoff})
    if (watching.size > 64) watching.delete(watching.keys().next().value!)
    observeAdmission(scope,now)
  }
  return accepted
}

async function openChat(read:ReadTaskSurface, title:string, body:string, attempt:TaskAttempt) {
  const source = read()
  const ticket = source?.access.captureCurrentModelAuthorityTicket()
  const choice = source?.access.selectedRunModelChoice
  if (!source || !choice || !ticket || !enabled(source)) return false
  const {input,session,access,draft} = source
  const workspaceId = input.selectedWorkspace.id
  const valid = () => {
    const current = read()
    return current && enabled(current) && current.input.conversationId === input.conversationId
      && current.session.modelAuthorityIdentity === session.modelAuthorityIdentity && current.input.selectedWorkspace.id === workspaceId && current.access.isModelAuthorityTicketCurrent(ticket)
  }
  const wasBusy = busy(source)
  let executionContext = wasBusy ? await separateCheckout(source) : undefined
  if (executionContext === null || !valid()) return false
  const route = codevalancheCreateWorkspaceConversationRequest(workspaceId)
  const response = await codevalancheRouteFetch(route.path,{
    method:route.method, headers:{"content-type":"application/json"},
    body:JSON.stringify({title,idempotencyKey:buildStudioChatPromptDraftId()}),
  })
  if (!response.ok) return false
  const payload = await response.json() as {conversation?:{id?:unknown}}
  const target = typeof payload?.conversation?.id === "string" ? payload.conversation.id.trim() : ""
  if (!target || target === input.conversationId || !valid()) return false
  const current = read()
  if (!current) return false
  if (!wasBusy && busy(current)) executionContext = await separateCheckout(source)
  if (executionContext === null || !valid()) return false
  const seed = buildStudioChatComposerRunDraft({
    ...buildAgentChatRunChoiceSelection(choice,session.chat.selectedChatModelId),mode:"chat",
    reasoningEffort:access.selectedChatModelIntelligence,body,attachments:[],attachmentBatchId:buildStudioChatAttachmentBatchId(),
    workspaceRevision:draft.getActiveComposerDraftWorkspaceRevision(),executionContext,
  })
  writeStoredComposerRunDraftState(input.composerDraftStorageSubject,workspaceId,target,seed)
  const stored = readStoredComposerRunDraftState(input.composerDraftStorageSubject,workspaceId,target,seed.workspaceRevision)
  if (stored?.kind !== "resolved" || stored.draft.id !== seed.id || stored.draft.body !== body || !valid()) return false
  if (pending) abandon(pending)
  attempt.link(target)
  const request: Handoff = {attempt,workspaceId,identity:session.modelAuthorityIdentity,source:input.conversationId,target,seed}
  pending = request
  try {
    session.router.push(buildStudioConversationHref(workspaceId,target))
    scheduleCancellableBrowserTimeout(()=>abandon(request),30_000)
    return true
  } catch { abandon(request); return false }
}

export function SuggestedTaskProvider(props: Surface & {children: ReactNode}) {
  const latest = useRef<Surface | null>(null)
  const mount = useRef(Symbol())
  const ready = enabled(props)
  const scope = JSON.stringify([props.session.modelAuthorityIdentity,props.input.conversationId])
  useLayoutEffect(()=>{
    latest.current = props
    observeAdmission(scope,props)
    const request = pending
    const {input,session} = props
    if (request && !input.preserveConversationModelChoice && !input.sideChatModelSource) {
      // StrictMode replays effects on the same instance. A second visit
      // mounts a new owner and can restore the draft, never its send.
      if (request.workspaceId !== input.selectedWorkspace.id || request.identity !== session.modelAuthorityIdentity || (request.owner && request.owner !== mount.current)
        || (input.conversationId !== request.target && (request.owner || input.conversationId !== request.source))) abandon(request)
      else if (input.conversationId === request.target) {
        request.owner = mount.current
        if (ready && matches(props,request)) queueMicrotask(()=>{
          const current = latest.current
          if (pending !== request || !current || !matches(current,request)) return
          pending = null
          const failed = () => {
            request.attempt.refused()
            if (latest.current?.session.modelAuthorityIdentity === request.identity && latest.current.input.conversationId === request.target) input.setError(t("studio.core.suggestedTaskFailed"))
          }
          void deliver(()=>latest.current,request.seed.body,request.attempt,request).then(ok=>{if (!ok) failed()}).catch(failed)
        })
        else if (session.isActiveConversationChatStateCurrent && session.chat.agentPrompt && session.chat.agentPrompt !== request.seed.body) abandon(request)
      }
    }
    return ()=>{
      latest.current = null
      if (request?.owner === mount.current) queueMicrotask(()=>{
        if (!latest.current) abandon(request)
      })
    }
  })
  const workspaceId = props.input.selectedWorkspace.id
  const workspaceRoot = props.input.selectedWorkspace.rootDir
  const visible = !props.input.preserveConversationModelChoice && !props.input.sideChatModelSource
    && props.session.isActiveConversationChatStateCurrent
  const actions = useMemo<SuggestedTaskActions | null>(()=>visible ? {
    scope, disabled:!ready,
    open(target) {
      const current = latest.current
      if (current && scope === JSON.stringify([current.session.modelAuthorityIdentity,current.input.conversationId])
        && current.input.selectedWorkspace.id === workspaceId && target !== current.input.conversationId) {
        current.session.router.push(buildStudioConversationHref(workspaceId,target))
      }
    },
    progress(group,row) {
      return <SuggestedTaskProgress group={group} row={row} workspaceId={workspaceId} workspaceRoot={workspaceRoot}/>
    },
    start(task,destination,attempt) {
      const current = latest.current
      if (!current || !ready || current.input.selectedWorkspace.id !== workspaceId || scope !== JSON.stringify([current.session.modelAuthorityIdentity,current.input.conversationId])) return Promise.resolve(false)
      const body = task.title + "\n" + task.sentence
      return destination === "here" ? deliver(()=>latest.current,body,attempt) : openChat(()=>latest.current,task.title,body,attempt)
    },
  } : null,[ready,scope,visible,workspaceId,workspaceRoot])
  return <SuggestedTaskContext.Provider value={actions}>{props.children}</SuggestedTaskContext.Provider>
}
