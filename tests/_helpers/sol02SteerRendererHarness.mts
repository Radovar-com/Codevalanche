import fs from "node:fs"
import { execFileSync } from "node:child_process"
import ts from "typescript"
import { chromium } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "./codevalancheChromiumComponentBundle.mts"
import { SteerReceiptSchema } from "../../lib/agent/codevalancheSteerWire.ts"
import { steerBodyHash, steerIntentKey } from "./steerReceiptHash.mts"

export function sol02Receipt(runId: string, messageId: string, message: string, overrides: any = {}, harnessId = "codex") {
  const scope = { tenantId: "tenant", userId: "user", workspaceId: "workspace_A", conversationId: "conversation_A", runId, intentId: messageId, ...overrides }
  return SteerReceiptSchema.parse({ format: "codevalanche.steer_receipt.v1", scope, key: steerIntentKey(scope), bodySha256: steerBodyHash(message), message, materials: [], attemptId: randomUUID(), phase: "accepted", createdAt: "2026-10-15T00:00:00.000Z", native: { harnessId, acceptedAt: "2026-10-15T00:00:01.000Z" }, refusal: null, projection: "complete" })
}
function parts() {
  const file = "app/studio/_components/containers/AgentChatContainer.tsx"
  // SOL02_STEER_SOURCE_REVISION mounts a whole committed revision (container and every module) for before/after evidence.
  const revision = process.env.SOL02_STEER_SOURCE_REVISION || (process.env.SOL02_STEER_BASELINE ? "a77ddbe4cae1f96140a55ce1f4a08f9899b0fd5b" : "")
  const owners = ["app/studio/_components/containers/useAgentChatSessionState.ts", "app/studio/_components/containers/useAgentChatDelivery.ts"]
  const files = revision && !execFileSync("git", ["ls-tree", "--name-only", revision, "--", ...owners], { encoding: "utf8" }).trim()
    ? [file] : owners
  const source = files.map(owner => revision
    ? execFileSync("git", ["show", revision + ":" + owner], { encoding: "utf8" })
    : fs.readFileSync(owner, "utf8")).join("\n")
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const hook: string[] = []
  let sender = "", hasReceiptPresentation = false
  const visit = (node: ts.Node) => {
    if (ts.isVariableStatement(node)) {
      const binding = node.declarationList.declarations.find(value => ts.isIdentifier(value.name)
        && ["steerReceipts", "steerModelId", "steerRunId", "steerBinding", "steerOutbox"].includes(value.name.text))
      if (binding && ts.isIdentifier(binding.name)) {
        hook.push(node.getText(ast))
        if (binding.name.text === "steerReceipts") {
          hasReceiptPresentation = true
          hook.push("const { pendingSteerAttemptRef, setComposerSteerAttemptsByConversation } = steerReceipts;")
        }
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === "steerRunningAgent") sender = node.getText(ast)
    ts.forEachChild(node, visit)
  }
  visit(ast); if (!sender) throw Error("Actual sender missing")
  return { hook: hook.join("\n") || "const steerOutbox={recovering:false};", sender, hasReceiptPresentation }
}
export async function mountSol02SteerRenderer(t: any, outcome: "accepted" | "unknown" | "foreign" | "lost" = "accepted", options: { strict?: boolean; presentation?: boolean; switchableModel?: boolean; noPendingPrompt?: boolean } = {}) {
  const code = parts(), posts: any[] = [], lookups: any[] = [], errors: string[] = [], unexpected: string[] = []
  const receipts = new Map<string, ReturnType<typeof sol02Receipt>>()
  let release!: () => void, releaseLookup: (() => void) | null = null, lookupGate = Promise.resolve(), lookupUnknown = false
  const held = new Promise<void>(resolve => { release = resolve })
  const entry = `
import React from'react';import{createRoot}from'react-dom/client';
import{TooltipProvider}from'@/components/ui/tooltip';
import{CodevalancheStudioComposerEditorRow as Editor}from'@/app/studio/_components/CodevalancheStudioComposerEditorRow';
import{CodevalancheStudioChatPendingAttachments as Attachments}from'@/app/studio/_components/CodevalancheStudioChatComposerAttachments';
import{useStudioComposerDraft}from'@/app/studio/_components/containers/useStudioComposerDraft';
import{useAgentChatSteerOutbox}from'@/app/studio/_components/containers/useAgentChatSteerOutbox';
import{useAgentChatSteerReceiptPresentation}from'@/app/studio/_components/containers/useAgentChatSteerReceiptPresentation';
import{getCodevalancheSessionSnapshot,refreshCodevalancheSession}from'@/lib/codevalanche/session/codevalancheSessionStore';
import{createStudioActiveRunRegistry,createStudioRunAuthorityFence}from'@/app/studio/_components/containers/useStudioRunController';
import{createAgentChatSubmitEntryActions}from'@/app/studio/_components/containers/agentChatSubmitEntryActions';
import{createAgentChatWorkingRunReader}from'@/app/studio/_components/containers/agentChatRunActivity';
import{selectAgentChatFollowUpAttachments}from'@/app/studio/_components/containers/agentChatFollowUpAttachments';
import{classifyCodevalancheComposerSteerDelivery}from'@/lib/ai/codevalancheComposerFollowUpContract';
import{CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE}from'@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel';
import{IndexedDbSteerClientStorage}from'@/lib/agent/codevalancheSteerClientIndexedDb';
import{settleAgentChatComposerLocalSteerAttempt}from'@/app/studio/_components/containers/agentChatComposerSteerReceiptState';
import{readStoredComposerRunDraftState}from'@/app/studio/_components/containers/studioComposerDraftStorage';
// presentation: the steered message's bubble and row as AgentChatContainer wires them (B2/B13), and a
// remounted conversation that opens on its saved draft, as the draft continuity restore does.
const withPresentation=${Boolean(options.presentation)};const switchableModel=${Boolean(options.switchableModel)};
const claudeChoice={connectionId:'claude_A',driverId:'claude-code',modelId:'opus_A',harnessId:'claude-code'};
window.__savedDraftBody=()=>{const saved=readStoredComposerRunDraftState({tenantId:'tenant',userId:'user'},'workspace_A','conversation_A','commit:none|updated:2026-10-15T00:00:00.000Z');return saved?.kind==='resolved'?saved.draft.body:null};
const hasReceiptPresentation=${code.hasReceiptPresentation};
const noop=()=>{};window.__ui={unhandled:[],results:[],errors:[],actions:[]};window.addEventListener('unhandledrejection',e=>window.__ui.unhandled.push(String(e.reason)));
function App(){
 const[account,setAccount]=React.useState('account_A'),[userId,setUserId]=React.useState('user');const[projection,setProjection]=React.useState({runId:'run_A',status:'running'});const[version,force]=React.useState(0);
 const[chat,setChat]=React.useState(()=>({agentPrompt:withPresentation?window.__savedDraftBody()??'':'',selectedChatModelId:switchableModel?'opus_A':'model_A',pendingChatAttachments:[],attachmentBatchId:'batch_A',pendingPrompt:switchableModel&&${!options.noPendingPrompt}?{modelId:'opus_A',modelChoice:claudeChoice}:null,queuedPrompts:[],composerReferences:[],chatModelOptions:[],isRunningAgent:true,localEntries:[]}));
 const current=React.useRef(chat);current.current=chat;const[busy,setBusy]=React.useState(false);const chatInputRef=React.useRef(null),workspaceRevisionRef=React.useRef('revision');
 const activeConversationKey='workspace_A:conversation_A';const ctx={workspaceId:'workspace_A',conversationId:'conversation_A',conversationKey:activeConversationKey};
 const activeStudioRunRegistry=React.useMemo(()=>{const r=createStudioActiveRunRegistry();r.register(ctx,{kind:'native_full',serverRunId:'run_A',controller:new AbortController()});return r},[]);
 const input={selectedWorkspace:{id:'workspace_A',updatedAt:'2026-10-15T00:00:00.000Z'},conversationId:'conversation_A',composerDraftStorageSubject:{tenantId:'tenant',userId},setError:value=>window.__ui.errors.push(value)};
 const modelAuthorityIdentity=JSON.stringify(['tenant',userId,'workspace_A']);const selectedChatModel={modelChoice:chat.selectedChatModelId==='opus_A'?claudeChoice:{connectionId:account,harnessConnectionId:null,driverId:'codex',modelId:'model_A',harnessId:'codex'}};const selectedHarnessId=selectedChatModel.modelChoice.harnessId;
 const authority={workspaceId:"workspace_A",conversationKey:activeConversationKey,modelAuthorityIdentity,modelAuthorityEpoch:JSON.stringify([modelAuthorityIdentity,account,version])};const surface=React.useRef(authority);surface.current=authority;const modelFence=createStudioRunAuthorityFence({...authority,activeConversationKey,isActiveConversationChatStateCurrent:true,readBoundConversationKey:()=>surface.current.conversationKey,readBoundModelAuthorityIdentity:()=>surface.current.modelAuthorityIdentity,readBoundModelAuthorityEpoch:()=>surface.current.modelAuthorityEpoch,readLatestModelAuthorityIdentity:()=>surface.current.modelAuthorityIdentity,readCurrentAuthority:()=>surface.current,continuationControllers:new Map(),setError:input.setError});
 const desktopAgentProjection=projection?{...projection,runModelBinding:{selectedModelId:switchableModel?'opus_A':'model_A',modelChoice:switchableModel?claudeChoice:selectedChatModel.modelChoice}}:null,agentChatRunActivity={isRunning:true},followUpCapability={effectiveBehavior:'steer',steerSupported:true};
 const update=patch=>{current.current={...current.current,...patch};setChat(current.current)};
 const dispatchChatActionForConversation=(key,action)=>{window.__ui.actions.push({key,action});if(action.type==='chat/setPrompt')update({agentPrompt:action.prompt});if(action.type==='chat/addLocalEntries')update({localEntries:[...current.current.localEntries,...action.entries.filter(e=>!current.current.localEntries.some(old=>old.id===e.id))]})};
 const getConversationChatState=()=>current.current;
 const readWorkingRun=createAgentChatWorkingRunReader({conversationKey:activeConversationKey,isCurrent:()=>true,readPendingHandoffRunId:()=>null,activeStudioRunRegistry,getConversationChatState,readDesktopAgentProjection:()=>desktopAgentProjection});
 const readWorkingRunId=()=>readWorkingRun().runId;
 const handle=useStudioComposerDraft({storageSubject:input.composerDraftStorageSubject,workspaceId:'workspace_A',conversationId:'conversation_A',selectedWorkspace:input.selectedWorkspace,workspaceRevisionRef,getDraftInputs:()=>({body:current.current.agentPrompt,attachments:current.current.pendingChatAttachments,attachmentBatchId:current.current.attachmentBatchId,modelId:'model_A',reasoningEffort:null,mode:'write'})});
 const{captureComposerDraftSubmissionState,restoreComposerDraftContent,patchActiveComposerDraft,patchStoredComposerDraft,composerDraftRef}=handle;
 const ${code.hasReceiptPresentation ? "" : "pendingSteerAttemptRef=React.useRef(new Map()),"}isSubmittingRef=React.useRef(new Map()),queueHandOverTokensRef=React.useRef(new Set()),queueHandOverChainRef=React.useRef(new Map());
 const setStudioFeedbackToast=toast=>window.__ui.errors.push(toast);
 ${code.hook}
 ${code.sender}
 const dispatch=action=>dispatchChatActionForConversation(activeConversationKey,action);
 const change=body=>{update({agentPrompt:body});patchActiveComposerDraft({body,pendingAdmissionKey:undefined})};
 const actions=createAgentChatSubmitEntryActions({input,selectedHarnessId:'codex',nativePermission:{contractId:'codex',value:'workspace',native:{permissions:'workspace'}},permissionDiscovery:{isPolicyCurrent:()=>true},captureCurrentModelAuthorityTicket:modelFence.captureCurrentModelAuthorityTicket,isModelAuthorityTicketCurrent:modelFence.isModelAuthorityTicketCurrent,materializingDraftsRef:{current:new Map()},activeConversationKey,chatInputRef,chat,queueFollowUpForMaterializingConversation:async()=>{throw Error('unexpected materializing')},isSubmittingRef,queueHandOverTokensRef,annotationChips:{chips:[]},submitAnnotatedComposerTurn:async()=>{throw Error('unexpected annotation')},agentChatRunActivity,dispatch,patchActiveComposerDraft,pendingSteerAttemptRef,steerRunningAgent,setStudioFeedbackToast,followUpCapability,activeStudioRunRegistry,desktopAgentProjection,readLiveRunModelBinding:id=>id===desktopAgentProjection?.runId?desktopAgentProjection.runModelBinding:undefined,readLiveRun:readWorkingRun,readQueuedPrompts:()=>chat.queuedPrompts,queueHandOverChainRef,failedSendRetryMarkersRef:{current:{peek:()=>null,take:()=>null}},resolveChatModelSelectionForSubmit:()=>({chat,selectedChatModel:null}),getActiveComposerDraftWorkspaceRevision:handle.getActiveComposerDraftWorkspaceRevision,composerDraftRef,queueFollowUpPrompt:async()=>{throw Error('unexpected queue')},primeSubmittedTurnAutoFollow:noop,submitDraftAfterPermission:async()=>{throw Error('unexpected start')},cancelSubmittedTurnAutoFollow:noop,isSteerOutboxRecovering:()=>steerOutbox.recovering,
   ...(withPresentation?{getConversationChatState,dispatchChatActionForConversation,patchStoredComposerDraft,setComposerSteerAttemptsByConversation,activeConversationKeyRef:{current:activeConversationKey}}:{})});
 const submitEntryActions=actions;
 // The steered message's own row state, as the transcript reads it (receipts beside each message).
 window.__receipts=()=>hasReceiptPresentation?steerReceipts.receipts.map(({retry,...receipt})=>({...receipt,hasRetry:typeof retry==='function'})):[];
 window.__retrySteer=messageId=>{const receipt=hasReceiptPresentation?steerReceipts.receipts.find(value=>value.messageId===messageId):null;if(!receipt?.retry)return false;receipt.retry();return true};
 window.__read=()=>({chat:current.current,pending:[...pendingSteerAttemptRef.current.values()],busy,recovering:steerOutbox.recovering,ui:window.__ui});
 window.__attach=()=>{const attachments=[...current.current.pendingChatAttachments,{localId:'new_local',id:'new_ref',batchId:'new_batch',fileName:'new.txt',mimeType:'text/plain',kind:'document',sizeBytes:3,status:'ready'}];update({pendingChatAttachments:attachments});patchActiveComposerDraft({attachments,attachmentBatchId:'new_batch'})};
 window.__account=setAccount;
 window.__selectNextModel=()=>update({selectedChatModelId:'model_A',selectedChatModelReasoning:'high'});
 window.__steerLive=message=>steerRunningAgent({runId:'run_A',messageId:crypto.randomUUID(),message},{steerChosenForThisMessage:true});
 window.__actor=hasReceiptPresentation?async value=>{
   await window.__sol02SetSessionUser(value);
   setUserId(value);
   await refreshCodevalancheSession();
 }:setUserId;
 // The live composer also submits from the keyboard during a steer handover.
 window.__submitFollowUp=()=>{void actions.handleRunAgentLoop({preventDefault:noop},null).then(result=>window.__ui.results.push(result))};
 window.__legacy=()=>pendingSteerAttemptRef.current.set(activeConversationKey,{runId:"run_A",messageId:"legacy_intent",message:current.current.agentPrompt});
 window.__publishRun=runId=>setProjection(runId ? {runId,status:'running',nativeRunStatus:'running'} : null);
 window.__run=runId=>{activeStudioRunRegistry.unregister(ctx);activeStudioRunRegistry.register(ctx,{kind:'native_full',serverRunId:runId,controller:new AbortController()});window.__publishRun(runId);force(value=>value+1)};
 window.__records=async()=>{const storage=new IndexedDbSteerClientStorage();try{return await storage.page(JSON.stringify([JSON.stringify(['tenant','user','workspace_A']),'tenant','user','workspace_A','conversation_A']),null,50)}finally{await storage.close()}};
 React.useEffect(()=>{window.__ready=true},[]);
 return <form onSubmit={async event=>{event.preventDefault();if(isSubmittingRef.current.has(activeConversationKey))return;setBusy(true);try{window.__ui.results.push(await actions.handleRunAgentLoop(event,null))}finally{setBusy(false)}}>
 <Editor input={{...input,chatInputRef,agentPrompt:chat.agentPrompt,onChangeAgentPrompt:change,isRunningAgent:true,isSubmittingPrompt:busy||steerOutbox.recovering,onStopAgentRun:noop}} canQueuePrompt={Boolean(chat.agentPrompt.trim())} canSubmitPrompt={false} composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} handleComposerKeyDown={noop} handlePasteAttachment={noop} isNewConversationDraft={false} setSlashCommandTriggerFromTextarea={noop} slashCommandMenuOpen={false} slashMenuCommands={[]} syncAgentPromptFromTextarea={element=>{if(element.value!==current.current.agentPrompt)change(element.value)}}/>
 <Attachments attachments={chat.pendingChatAttachments} attachmentFeedback={null} onPreviewAttachment={noop} onRemoveAttachment={noop} onDismissAttachmentFeedback={noop}/>
 <output data-testid='entries'>{JSON.stringify(chat.localEntries)}</output></form>
}
let root=null,mountKey=0;
const mount=()=>(root??=createRoot(document.getElementById('root'))).render(<TooltipProvider>${options.strict ? "<React.StrictMode><App key={mountKey}/></React.StrictMode>" : "<App key={mountKey}/>"}</TooltipProvider>);
// A pane switch and back: the conversation's chat mounts again in the same window (no reload).
window.__remount=()=>{window.__ready=false;mountKey+=1;mount()};
if(hasReceiptPresentation){
 void refreshCodevalancheSession().then(()=>{
  if(!getCodevalancheSessionSnapshot().authorized)throw Error('Steer fixture session was not confirmed');
  mount();
 });
}else mount();`
  const script = await buildCodevalancheChromiumBundle({ entry, ...(process.env.SOL02_STEER_SOURCE_REVISION ? { sourceRevision: process.env.SOL02_STEER_SOURCE_REVISION } : {}),
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } })
  const browser = await chromium.launch({ headless: true, ...(process.env.CODEVALANCHE_TEST_CHROMIUM_EXE ? { executablePath: process.env.CODEVALANCHE_TEST_CHROMIUM_EXE } : {}), args: ["--disable-gpu", "--disable-gpu-shader-disk-cache"] })
  t.after(async () => { release(); releaseLookup?.(); await browser.close() })
  const page = await browser.newPage()
  page.on("pageerror", error => errors.push(error.message))
  let sessionUser = "user"
  if (code.hasReceiptPresentation) await page.exposeFunction("__sol02SetSessionUser", (userId: string) => { sessionUser = userId })
  await page.route("https://sol02-handoff.test/**", async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.pathname === "/") return await route.fulfill({ contentType: "text/html", body: "<meta charset='utf-8'><div id='root'></div><script>" + script.replaceAll("</script", "<\\/script") + "</script>" })
    if (code.hasReceiptPresentation && url.pathname === "/api/codevalanche/auth/session" && request.method() === "GET") {
      return await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, session: { tenantId: "tenant", userId: sessionUser } }) })
    }
    if (url.pathname.endsWith("/steer")) {
      const body = request.postDataJSON(), runId = decodeURIComponent(url.pathname.split("/").at(-2)!)
      const key = runId + ":" + body.messageId
      if (body.action === "reconcile") {
        lookups.push(body); await lookupGate
        const receipt = lookupUnknown ? null : receipts.get(key) ?? null
        return await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: receipt !== null, runId, messageId: `desktop-run-steer:${runId}:${body.messageId}`, receipt }) })
      }
      posts.push(body)
      const receipt = sol02Receipt(runId, body.messageId, body.message, outcome === "foreign" ? { runId: "foreign" } : {}, options.switchableModel ? "claude-code" : "codex")
      receipts.set(key, receipt)
      await held
      if (outcome === "lost") return await route.abort("connectionreset")
      return await route.fulfill({ status: outcome === "unknown" ? 503 : 200, contentType: "application/json", body: JSON.stringify(outcome === "unknown" ? { ok: false, error: "steer_delivery_indeterminate" } : { ok: true, runId, messageId: `desktop-run-steer:${runId}:${body.messageId}`, createdAt: receipt.native!.acceptedAt, receipt }) })
    }
    if (url.pathname.endsWith("/ui-state") || url.pathname.endsWith("/studio-ui-state")) return await route.fulfill({ contentType: "application/json", body: '{"ok":true}' })
    unexpected.push(request.method() + " " + url.pathname); await route.fulfill({ status: 501, contentType: "application/json", body: '{}' })
  })
  await page.goto("https://sol02-handoff.test/")
  await page.waitForFunction(() => (window as any).__ready && !(window as any).__read().recovering, null, { timeout: 10000 }).catch(error => { throw Error(JSON.stringify(errors) + String(error)) })
  await page.getByRole("textbox").fill("exact text")
  return { page, release, posts, lookups, errors, unexpected, holdLookup() { lookupGate = new Promise<void>(resolve => { releaseLookup = resolve }) }, releaseLookup() { releaseLookup?.() }, async waitForLookup() { const deadline = Date.now() + 10000; while (!lookups.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10)); if (!lookups.length) throw Error("No readonly lookup") }, async waitForPost() { const deadline = Date.now() + 10000; while (!posts.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10)); if (!posts.length) throw Error("No transport after durable prepare: " + JSON.stringify(await page.evaluate(() => (window as any).__read()))) }, lookupUnknown(value: boolean) { lookupUnknown = value } }
}
