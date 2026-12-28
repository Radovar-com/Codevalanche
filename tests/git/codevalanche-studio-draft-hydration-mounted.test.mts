import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test, { after, before } from "node:test"
import ts from "typescript"
import { chromium, type Browser, type Page } from "@playwright/test"
import { formatStudioComposerReference } from "../../app/studio/_components/codevalancheStudioComposerReferenceModel.ts"
import { ROUTE_CATALOG_SPECIFIERS, routeCatalogCommonJs } from "../helpers/routeCatalogModule.mts"

const root = path.resolve(import.meta.dirname, "../..")
const runtimeRequire = createRequire(import.meta.url)
const compile = (source: string) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText

async function sourceParts(file: string, names: string[], hydration = false, optional: string[] = []) {
  const tree = ts.createSourceFile(file, await fs.readFile(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const parts: Record<string, string> = {}
  function visit(node: ts.Node) {
    const wanted = (name: string) => names.includes(name) || optional.includes(name)
    if (ts.isFunctionDeclaration(node) && node.name && wanted(node.name.text)) parts[node.name.text] = node.getText(tree)
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && wanted(declaration.name.text)) parts[declaration.name.text] = node.getText(tree)
      }
    }
    if (hydration && ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      && node.expression.expression.getText(tree) === "useEffect"
      && node.getText(tree).includes("fetchStudioWorkspaceComposerDraft({ workspaceId, conversationId }")) parts.hydration = node.getText(tree)
    if (hydration && ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      && node.expression.expression.getText(tree) === "useEffect"
      && node.getText(tree).includes("const transition = buildAgentChatWorkspaceRevisionTransition")) parts.revisionEffect = node.getText(tree)
    if (hydration && ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      && node.expression.expression.getText(tree) === "useEffect"
      && node.getText(tree).includes("const storedRunDraft = readStoredComposerRunDraftState")) parts.localRestore = node.getText(tree)
    if (hydration && ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      && node.expression.expression.getText(tree) === "useEffect"
      && node.getText(tree).includes('modelId: terminalDefaultChatModelId')) parts.terminalDefault = node.getText(tree)
    // Defect D (1.1.85.2): the late repair when the conversation report arrives after a filled-in model.
    if (hydration && ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      && node.expression.expression.getText(tree) === "useEffect"
      && node.getText(tree).includes("const pending = pendingAppModelChoiceRef.current")) parts.lateConversationModel = node.getText(tree)
    if (hydration && ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)
      && node.expression.left.getText(tree) === "locallyRestoredComposerModelRef.current") parts.localModelProvenance = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const name of [...names, ...(hydration ? ["hydration"] : [])]) assert.ok(parts[name], `production ${name} must be mounted`)
  return parts
}

type InitialDraft = { body?: string; modelId?: string; reasoningEffort?: string | null; references?: string[]; localModelOwned?: boolean; navigation?: boolean
  /** A saved conversation instead of New task, and its report as the first render sees it (null: still loading). */
  conversationId?: string; conversation?: unknown
  /** Defect D rev 5: whether the model list can offer a saved choice yet, and the durable app document. */
  restorable?: boolean; appUiState?: unknown
  /** The chips this conversation's chat state already shows when the local restore runs (bug #4). */
  attachments?: unknown[]; attachmentBatchId?: string }

async function prepareModules() {
  const modules: Record<string, string | ((initial: InitialDraft) => string)> = {}
  for (const [id, file] of Object.entries({ react: "react.development.js", "react/jsx-runtime": "react-jsx-runtime.development.js", "react-dom": "react-dom.development.js", "react-dom/client": "react-dom-client.development.js", scheduler: "scheduler.development.js" })) {
    const packageName = id.startsWith("react-dom") ? "react-dom" : id.startsWith("react/") ? "react" : id
    modules[id] = await fs.readFile(path.join(path.dirname(runtimeRequire.resolve(`${packageName}/package.json`)), "cjs", file), "utf8")
  }
  const container = {
    ...await sourceParts("app/studio/_components/containers/agentChatSubmitAdmissionActions.ts", ["mirrorSubmittedDraftRunToActiveDraft"]),
    // Defect D parts are optional here so the behaviour tests below, not a missing slice, are what fail without them.
    ...await sourceParts("app/studio/_components/containers/useAgentChatDraftContinuity.ts", ["setActiveComposerDraftWorkspaceRevision"], true,
      ["filledInModelRef", "pendingAppModelChoiceRef", "isFilledInModel", "markFilledInModel", "readSavedConversationModel", "applySavedConversationModel", "applyAppModelChoice", "savedConversationModelKey"]),
  }
  assert.ok(container.revisionEffect)
  const revision = await sourceParts("lib/codevalanche/workspace/workspaceRevision.ts", ["buildCodevalancheWorkspaceRevisionToken"])
  const transition = await sourceParts("app/studio/_components/containers/agentChatWorkspaceRevisionTransition.ts", ["buildAgentChatWorkspaceRevisionTransition"])
  const revisionStorage = await sourceParts("app/studio/_components/containers/studioComposerDraftStorage.ts", ["hasWorkspaceRevisionSensitiveDraftWork", "isOlderWorkspaceRevisionObservation"])
  const composer = await sourceParts("app/studio/_components/containers/useStudioComposerController.ts", ["handleChangeAgentPrompt", "composerBodyRevisionRef"])
  const selection = await sourceParts("app/studio/_components/containers/agentChatModelSelection.ts", ["applyAgentChatModelSelectionDecision"])
  const submittedClear = await sourceParts("app/studio/_components/containers/agentChatSubmittedDraftRestore.ts", ["clearAgentChatSubmittedComposerDraft"])
  // P3 (28 Nov 2026): a saved draft the transcript already holds as sent is not restored.
  const alreadySent = await sourceParts("app/studio/_components/containers/agentChatDurableDraftAlreadySent.ts", ["CLOCK_SLACK_MS", "isDurableDraftAlreadySent"], false, ["keepUnsentDraftFiles"])
  const draftFiles = await sourceParts("app/studio/_components/containers/studioComposerDraftAttachmentStorage.ts", ["isStoredText", "normalizeStoredComposerDraftAttachment"])
  const storage = await sourceParts("app/studio/_components/containers/studioComposerDraftStorage.ts", ["buildStudioChatComposerDraft", "buildStudioChatComposerDraftId", "patchStudioChatComposerDraft", "normalizeWorkspaceRevisionToken", "normalizeStoredWorkspaceModelPreference", "normalizeStoredComposerDraftReasoning", "normalizeStoredComposerDraftMode",
    // The local restore keeps the chips already on screen (bug #4, 9 Oct 2026).
    "mergeRestoredComposerDraftAttachments", "mergeRestoredAttachmentLists"])
  const preference = await sourceParts("lib/codevalanche/studio/studioUiStateDocument.ts", ["resolveStudioModelPreference"])
  const runSelection = {
    ...await sourceParts("lib/ai/codevalancheProviderContracts.ts", ["isCodevalancheAgentDefaultRunChoice"]),
    ...await sourceParts("lib/agent/codevalancheAgentRunSelection.ts", ["readCodevalancheAgentDefaultRunSelection"]),
  }
  const runDraft = await sourceParts("app/studio/_components/containers/studioComposerRunDraftModel.ts", ["buildStudioChatComposerRunDraft", "patchStudioChatComposerRunDraft", "nextSelectionTimestamp"])
  const sessionStore = await sourceParts("lib/codevalanche/session/codevalancheSessionStore.ts", ["INITIAL_SNAPSHOT", "state", "getCodevalancheSessionSnapshot", "beginCodevalancheSessionBoundRequest", "mayCodevalancheSessionBoundRequestPublish"])
  modules.session = compile(`${Object.values(sessionStore).join("\n")}
    // Register only this fixture's synthetic renderer subject, as the auth response does in Studio.
    state().snapshot={...state().snapshot,authorized:true,sessionGeneration:1,session:{tenantId:'tenant',userId:'user'}};
  `)
  modules["./studioComposerRunDraftModel.ts"] = compile(`
    const {buildStudioChatComposerDraft,buildStudioChatComposerDraftId,patchStudioChatComposerDraft}=require('storage');
    const {isCodevalancheAgentDefaultRunChoice,readCodevalancheAgentDefaultRunSelection}=require('runSelection');
    ${Object.values(runDraft).join("\n")}
  `)
  modules.runSelection = compile(Object.values(runSelection).join("\n"))
  modules["../../../../lib/agent/codevalancheAgentRunSelection.ts"] = "module.exports=require('runSelection');"
  const compileStorage = (navigation: boolean) => compile(`${Object.values(storage).join("\n")}
    const drafts=new Map();const key=(subject,workspaceId,conversationId)=>JSON.stringify([subject,workspaceId,conversationId]);
    exports.readStoredComposerDraftState=(subject,workspaceId,conversationId)=>drafts.get(key(subject,workspaceId,conversationId))??null;
    exports.writeStoredComposerDraftState=(subject,workspaceId,conversationId,draft)=>{if(${navigation})drafts.set(key(subject,workspaceId,conversationId),draft);globalThis.stored.push({workspaceId,conversationId,draft});};
    exports.readStoredComposerRunDraftState=(...scope)=>{const draft=exports.readStoredComposerDraftState(...scope);return draft?{kind:'resolved',draft}:null;};
    exports.writeStoredComposerRunDraftState=exports.writeStoredComposerDraftState;
  `)
  const navigationStorage = compileStorage(true)
  const transientStorage = compileStorage(false)
  modules.storage = initial => initial.navigation ? navigationStorage : transientStorage
  const durableClient = await sourceParts("app/studio/_components/containers/studioDurableUiStateClient.ts", [
    "saveStudioWorkspaceComposerDraft", "draftWriteKey", "flushStudioWorkspaceComposerDraft",
    "flushPendingStudioDurableWrites", "workspaceUiStatePath", "durableWriteInit", "keepaliveFits",
    "pendingDraftWrites", "draftWriteIntents", "draftBaseRevisions", "draftConflicts", "activeDraftReads", "draftWritesInFlight", "draftsTooLongToSave", "unconfirmedDraftWrites", "draftsFullAnnounced", "unansweredEdits", "readDraftWriteOutcome", "writeOverNewerRevision",
  ])
  // 1.1.91: judging a write's answer moved to its own module.
  const writeOutcome = await sourceParts("app/studio/_components/containers/studioDraftWriteOutcome.ts", [
    "STUDIO_COMPOSER_DRAFTS_FULL_CODE", "automaticChoiceIdentity", "sameDraftOptions", "sameExecutionContext", "inspectStudioDraftWrite",
  ])
  modules.durable = compile(`
    const STUDIO_DURABLE_DRAFT_DEBOUNCE_MS=250;const STUDIO_DURABLE_DRAFT_MAX_WAIT_MS=1000;const STUDIO_DURABLE_KEEPALIVE_MAX_BODY_BYTES=60000;
    const fetch=async(url,init)=>{const payload=JSON.parse(init.body);globalThis.writes.push({url,conversationId:payload.conversationId,draft:Object.hasOwn(payload,'composerRunDraft')?payload.composerRunDraft:payload.composerDraft});return {ok:true,json:async()=>({ok:true,composerDrafts:{[payload.conversationId]:payload.composerDraft}})};};
    const isEmptyStudioUiComposerDraft=draft=>!draft.body&&!draft.references?.length&&!draft.executionContext;
    const requestRouteWithin=(url,init)=>fetch(url,init);
    const {codevalancheRoutePath}=require('@/lib/generated/contracts/workspace-routes/index.ts');
    exports.toStudioUiComposerDraft=value=>({...value,references:value.references??[]});
    const StudioUiComposerDraftSchema={safeParse:data=>({success:Boolean(data),data})};
    ${Object.values(writeOutcome).join("\n")}
    ${Object.values(durableClient).join("\n")}
  `)
  modules["./studioComposerDraftStorage.ts"] = "module.exports=require('storage');"
  modules["./agentChatSavedConversationModel.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/agentChatSavedConversationModel.ts"), "utf8"))
  modules["./studioComposerContentIntent.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/studioComposerContentIntent.ts"), "utf8"))
  modules["./studioDurableUiStateClient.ts"] = "module.exports=require('durable');"
  modules["./studioChatAttachmentModel.ts"] = "exports.buildStudioChatAttachmentBatchId=()=> 'batch-test';"
  modules["@/lib/codevalanche/workspace/workspaceRevision.ts"] = compile(Object.values(revision).join("\n"))
  // REAL AND UNMODIFIED. The container's draft restore now waits for the boot's
  // request budget, and this module has no imports of its own, so it compiles
  // straight into this map. Nothing here declares a boot, so the barrier is a
  // pass-through — which is also the law being exercised: a surface mounted
  // outside a booting Studio has no boot to wait for.
  modules["@/lib/ui/codevalancheStudioBackgroundReads"] =
    compile(await fs.readFile(path.join(root, "lib/ui/codevalancheStudioBackgroundReads.ts"), "utf8"))
  modules["./studioComposerDraftContinuityActions.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/studioComposerDraftContinuityActions.ts"), "utf8"))
  modules["../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"] = compile(await fs.readFile(path.join(root, "lib/codevalanche/workspace/workspaceConversationTypes.ts"), "utf8"))
  modules.hook = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/useStudioComposerDraft.ts"), "utf8"))
  modules.entry = initial => compile(`
    const React=require('react'); const {useEffect,useRef}=React; const {createRoot}=require('react-dom/client');
    const {useStudioComposerDraft}=require('hook'); const {buildStudioChatComposerDraft,normalizeStoredWorkspaceModelPreference}=require('storage');
    const {normalizeWorkspaceRevisionToken,normalizeStoredComposerDraftMode}=require('storage');
    const {buildStudioChatComposerRunDraft}=require('./studioComposerRunDraftModel.ts');
    const {isCodevalancheAgentDefaultRunChoice}=require('runSelection');
    const {getCodevalancheSessionSnapshot,beginCodevalancheSessionBoundRequest,mayCodevalancheSessionBoundRequestPublish}=require('session');
    const session=getCodevalancheSessionSnapshot();
    // The sliced hydration effect below now waits for the boot's request budget
    // before its two durable reads. Required real rather than stubbed: the
    // module has no imports of its own, and nothing in this suite declares a
    // boot, so it is a pass-through and the effect reads exactly when it did.
    const {runAfterCodevalancheStudioBootAdmission}=require('@/lib/ui/codevalancheStudioBackgroundReads');
    ${Object.values(revision).join("\n")}
    ${Object.values(revisionStorage).join("\n")}
    ${Object.values(transition).join("\n")}
    ${selection.applyAgentChatModelSelectionDecision}
    ${submittedClear.clearAgentChatSubmittedComposerDraft}
    ${alreadySent.CLOCK_SLACK_MS}
    ${alreadySent.isDurableDraftAlreadySent}
    ${alreadySent.keepUnsentDraftFiles ?? ""}
    const STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS=4000;const isPreviewableStoredChatAttachmentMimeType=type=>type.startsWith('image/');
    const buildStoredChatAttachmentPreviewUrl=(workspaceId,id)=>'preview:'+workspaceId+'/'+id;
    ${draftFiles.isStoredText}
    ${draftFiles.normalizeStoredComposerDraftAttachment}
    const normalizeStudioUiModelPreference=value=>value?.modelId?value:null;
    ${preference.resolveStudioModelPreference}
    globalThis.stored=[];globalThis.writes=[];globalThis.reads=[];
    globalThis.restorable=${initial.restorable ?? true};
    const fetchStudioAppUiState=async()=>(${JSON.stringify(initial.appUiState ?? null)}??{lastModelPreference:{modelId:'codex:app-default',reasoningEffort:'low'}});
    const fetchStudioWorkspaceComposerDraft=scope=>new Promise(resolve=>reads.push({scope,resolve}));
    const writeStoredAppModelPreference=()=>{};
    const CHAT_PENDING='chat/setPendingPrompt';const CHAT_RESET='chat/resetRunningProgress';const studioT=key=>key;
    const {DRAFT_WORKSPACE_CONVERSATION_ID,isDraftWorkspaceConversationId}=require('../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts');
    function App(){
      const [conversationId,setConversationId]=React.useState(${JSON.stringify(initial.conversationId ?? null)}??DRAFT_WORKSPACE_CONVERSATION_ID);
      const [conversation,setConversation]=React.useState(${JSON.stringify(initial.conversation ?? null)});
      const [chat,dispatch]=React.useReducer((state,action)=>{
        if(action.type==='chat/setPrompt')return {...state,agentPrompt:action.prompt};
        if(action.type==='chat/setComposerReferences')return {...state,composerReferences:action.references};
        if(action.type==='chat/setSelectedModelId')return {...state,selectedChatModelId:action.modelId};
        if(action.type==='chat/setPendingAttachments')return {...state,pendingChatAttachments:action.attachments};
        if(action.type==='chat/setAttachmentBatchId')return {...state,attachmentBatchId:action.batchId};
        if(action.type==='chat/setModelOptions')return {...state,chatModelOptions:action.options};
        return state;
      },{chatModelsStatus:'ready',chatModelOptions:[],pendingChatAttachments:${JSON.stringify(initial.attachments ?? [])},attachmentBatchId:${JSON.stringify(initial.attachmentBatchId ?? null)},queuedPrompts:[],isRunningAgent:false,agentPrompt:${JSON.stringify(initial.body ?? "")},composerReferences:${JSON.stringify(initial.references ?? [])},selectedChatModelId:${JSON.stringify(initial.modelId ?? "codex:workspace-default")}});
      const [reasoning,setSelectedChatModelReasoning]=React.useState(${JSON.stringify(initial.reasoningEffort ?? "low")});
      const [updatedAt,setUpdatedAt]=React.useState('2026-09-09T10:00:00.000Z');
      const input={selectedWorkspace:{id:'workspace',updatedAt},conversationId,conversation,setError:()=>{},composerDraftStorageSubject:{tenantId:'tenant',userId:'user'}};
      const activeConversationKey='workspace:'+conversationId;const activeConversationKeyRef=useRef(activeConversationKey);activeConversationKeyRef.current=activeConversationKey;
      const workspaceRevisionRef=useRef(buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace));
      const handle=useStudioComposerDraft({storageSubject:{tenantId:'tenant',userId:'user'},workspaceId:'workspace',conversationId,selectedWorkspace:input.selectedWorkspace,workspaceRevisionRef,getDraftInputs:()=>({body:chat.agentPrompt,attachments:[],attachmentBatchId:'batch-test',modelId:chat.selectedChatModelId,reasoningEffort:reasoning,mode:'chat'})});
      const {composerDraftRef,patchActiveComposerDraft,captureComposerDraftHydrationState,getActiveComposerDraftWorkspaceRevision,getComposerDraftWorkspaceRevision}=handle;
      if(!${Boolean(initial.navigation)}&&!composerDraftRef.current)composerDraftRef.current=buildStudioChatComposerDraft({body:chat.agentPrompt,attachments:[],attachmentBatchId:'batch-test',modelId:chat.selectedChatModelId,reasoningEffort:reasoning,mode:'chat',references:chat.composerReferences,workspaceRevision:buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace)});
      const isActiveConversationChatStateCurrent=true;const modelAuthorityIdentity='tenant:user';
      const workspaceModelPreferenceRef=useRef({modelAuthorityIdentity,preference:{modelId:'codex:workspace-default',reasoningEffort:'low'}});
      const locallyRestoredComposerModelRef=useRef(false);const unresolvedAutomaticScope=useRef(null);
      globalThis.defectDMounted=${Boolean(container.filledInModelRef && container.lateConversationModel)};
      const latestConversationRef=useRef(conversation);latestConversationRef.current=conversation;const durableRestoreRef=useRef(null);
      // Defect D: the provenance of a filled-in model and the conversation's own saved model (production).
      const {readAgentChatSavedConversationModel}=require('./agentChatSavedConversationModel.ts');
      const isAgentChatRestorableRunChoice=()=>globalThis.restorable!==false;
      const resolveAgentChatConfiguredInitialSelection=({preference})=>preference;const CodevalancheRunModelChoiceSchema={safeParse:()=>({success:false})};
      const buildAgentChatRunChoiceSelection=choice=>({modelId:choice.driverId+':'+choice.modelId,modelChoice:choice});
      const selectCapturedChoice=choice=>dispatch({type:'chat/setSelectedModelId',modelId:choice.driverId+':'+choice.modelId});
      ${container.filledInModelRef ?? ''}
      ${container.pendingAppModelChoiceRef ?? ''}
      ${container.applyAppModelChoice ?? ''}
      ${container.isFilledInModel ?? ''}
      ${container.markFilledInModel ?? ''}
      ${container.readSavedConversationModel ?? ''}
      ${container.applySavedConversationModel ?? ''}
      useEffect(()=>{const restoredDraft=${Boolean(initial.localModelOwned)}?composerDraftRef.current:null;const savedPreference=input.conversation?.modelPreference;const openedWithoutModel=false;${container.localModelProvenance ?? ""}},[activeConversationKey]);
      const dispatchChatActionForConversation=(key,action)=>{if(key===activeConversationKeyRef.current)dispatch(action);};
      const workspaceRevisionWorkspaceIdRef=useRef('workspace');
      const latestObservedWorkspaceRevisionRef=useRef({revision:workspaceRevisionRef.current,updatedAt});
      const setWorkspaceRevisionNotice=()=>{};const raiseWorkspaceRevisionNotice=React.useCallback(()=>{},[]);
      const countAgentChatPendingQueuedPrompts=prompts=>prompts.length;
      // Words only the session record has (point 7): this fixture has none.
      const restoreLaterSessionWords=async()=>{};
      ${container.setActiveComposerDraftWorkspaceRevision}
      ${container.revisionEffect}
      // Nobody here chose a model app-wide (tests/chat/start-sends-to-the-saved-model.test.mts covers the reading of it).
      const mayOpenOnDefaultModel=true;const setSavedModelAnswer=()=>{};
      const {readStoredComposerRunDraftState,writeStoredComposerRunDraftState,mergeRestoredComposerDraftAttachments}=require('storage');
      const readAuthorityBoundWorkspaceModelPreference=()=>null;
      // Q22: the local restore reads the last model the person chose (app-wide cache).
      const readStoredAppModelPreference=()=>null;
      const resolveCodevalancheStudioConversationModelFallback=()=>({modelId:'',reasoningEffort:null});
      const buildStudioChatAttachmentBatchId=()=> 'batch-test';
      const readStudioComposerReferenceSpellings=draft=>draft.references??[];
      ${initial.navigation ? container.localRestore : ''}
      ${container.hydration}
      const terminalDefaultChatModelId='openai:gpt-4o-mini';
      // 28 Nov 2026: the hydration effect asks an optional port for words carried from the composer left behind
      // (tests/chat/leaving-composer-carry.test.mts covers it); this fixture passes none, as a container may.
      const takeLeavingComposerCarry=undefined;
      ${initial.navigation ? container.terminalDefault : ''}
      ${container.savedConversationModelKey ?? ''}
      ${initial.navigation ? container.lateConversationModel ?? '' : ''}
      const queuedEditComposerStateRef=useRef({body:chat.agentPrompt});
      ${composer.composerBodyRevisionRef}
      const onChange=(()=>{const input={dispatch,patchActiveComposerDraft};${composer.handleChangeAgentPrompt};return handleChangeAgentPrompt;})();
      ${container.mirrorSubmittedDraftRunToActiveDraft}
      const pendingClear=useRef(null);
      globalThis.harness={
        read:()=>{require('durable').flushPendingStudioDurableWrites();return {body:chat.agentPrompt,references:chat.composerReferences,modelId:chat.selectedChatModelId,reasoning,draft:composerDraftRef.current,readCount:reads.length,writes,attachments:chat.pendingChatAttachments,attachmentBatchId:chat.attachmentBatchId};},
        finish:(index,draft)=>reads[index].resolve(draft),
        model:(modelId,reasoningEffort)=>applyAgentChatModelSelectionDecision({decision:{modelId,reasoningEffort,persistedReasoningEffort:reasoningEffort,modelChoice:undefined,model:null,shouldRecordNotice:false},selectModelId:modelId=>dispatch({type:'chat/setSelectedModelId',modelId}),setReasoningEffort:setSelectedChatModelReasoning,patchComposerDraft:patchActiveComposerDraft,recordNotice:()=>{}}),
        addReference:reference=>{const references=[reference];dispatch({type:'chat/setComposerReferences',references});patchActiveComposerDraft({references});},
        switch:(id='other')=>setConversationId(id),
        report:value=>setConversation(value),
        catalog:restorable=>{globalThis.restorable=restorable;dispatch({type:'chat/setModelOptions',options:[{id:'loaded-'+Date.now()}]});},
        remount:()=>{mountedRoot.unmount();mountedRoot=createRoot(document.getElementById('root'));mountedRoot.render(React.createElement(App));},
        beginClear:(queued=false)=>{
          const ownership=captureComposerDraftHydrationState();const submittedBody=chat.agentPrompt;
          pendingClear.current=()=>clearAgentChatSubmittedComposerDraft({
            submittedBody,currentBody:composerDraftRef.current?.body??'',isContentCurrent:ownership.isContentCurrent(),originatesFromQueueDrain:queued,
            runContext:{conversationId,conversationKey:activeConversationKey},activeConversationKey:activeConversationKeyRef.current,renderedConversationId:conversationId,
            clearActiveInput:()=>dispatch({type:'chat/setPrompt',prompt:''}),patchActiveComposerDraft,patchStoredComposerDraft:handle.patchStoredComposerDraft,
            clearSkillSelection:()=>{},
          });
        },
        accept:()=>pendingClear.current(),
        backgroundRevision:()=>setUpdatedAt('2026-09-09T11:00:00.000Z'),
      };
      return React.createElement('main',null,
        React.createElement('textarea',{'aria-label':'Draft',value:chat.agentPrompt,onChange:event=>onChange(event.target.value)}),
        React.createElement('button',{onClick:()=>onChange('')},'Clear'),
        React.createElement('button',{onClick:()=>mirrorSubmittedDraftRunToActiveDraft({id:'submitted',body:chat.agentPrompt},activeConversationKey)},'Send'));
    }
    let mountedRoot=createRoot(document.getElementById('root'));mountedRoot.render(React.createElement(App));
  `)
  // P07: the code under test builds its addresses from the generated route catalog.
  const catalog = routeCatalogCommonJs()
  for (const id of ROUTE_CATALOG_SPECIFIERS) modules[id] ??= catalog
  return Object.freeze(modules)
}

// Share only source text and the browser process. Each page evaluates its own
// factories, module cache, draft store and React tree with its own initial data.
let browser: Browser
let preparedModules: Awaited<ReturnType<typeof prepareModules>>
before(async () => {
  preparedModules = await prepareModules()
  browser = await chromium.launch({ headless: true })
})
after(async () => { await browser?.close() })

async function mount(t: { after: (callback: () => Promise<void>) => void }, initial: InitialDraft = {}): Promise<Page> {
  // newPage owns a fresh context. Closing the page also closes its storage and routes.
  const page = await browser.newPage()
  t.after(() => page.close())
  const pageErrors: string[] = []
  page.on("pageerror", error => pageErrors.push(error.message))
  t.after(async () => { assert.deepEqual(pageErrors, [], "mounted production handlers must not throw") })
  await page.route("http://127.0.0.1/draft-fixture", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/draft-fixture")
  const factories = Object.entries(preparedModules).map(([id, source]) => `${JSON.stringify(id)}:function(module,exports,require,process){\n${typeof source === "string" ? source : source(initial)}\n}`).join(",")
  await page.addScriptTag({ content: `(()=>{const factories={${factories}},cache={};function require(id){if(cache[id])return cache[id].exports;const module={exports:{}};cache[id]=module;if(!factories[id])throw Error('missing '+id);factories[id](module,module.exports,require,{env:{NODE_ENV:'development'}});return module.exports;}require('entry');})();` })
  await page.waitForFunction(() => globalThis.harness?.read().readCount === 1)
  return page
}

const durable = (patch = {}) => ({ body: "durable A", modelId: "codex:saved-model", reasoningEffort: "high", references: [], workspaceRevision: "rev-saved", mode: "chat", updatedAt: "2026-09-09T10:00:00.000Z", ...patch })
const FILE_REFERENCE = formatStudioComposerReference({ kind: "file", path: "app/page.tsx" })
test("navigation remount retains unsent text and the exact selected model over a ready discovery default", async t => {
  const page = await mount(t, { navigation: true, modelId: "" })
  await page.evaluate(() => globalThis.harness.model("codex:gpt-5.5", "high"))
  await page.getByRole("textbox", { name: "Draft" }).fill("QA-DRAFT-20260913")
  await page.evaluate(() => globalThis.harness.remount())
  await page.waitForFunction(() => globalThis.harness.read().readCount === 2)
  const result = await page.evaluate(() => globalThis.harness.read())
  assert.equal(result.body, "QA-DRAFT-20260913")
  assert.equal(result.modelId, "codex:gpt-5.5")
})
for (const queued of [false, true]) {
  test(`${queued ? 'queued' : 'direct'} acceptance preserves newer draft edits across a later remount`, async t => {
    const page = await mount(t, { navigation: true, modelId: "" })
    await page.getByRole("textbox", { name: "Draft" }).fill("submitted")
    await page.evaluate(queued => globalThis.harness.beginClear(queued), queued)
    await page.getByRole("textbox", { name: "Draft" }).fill("QA-DRAFT-20260913")
    await page.evaluate(() => globalThis.harness.accept())
    await page.evaluate(() => globalThis.harness.remount())
    await page.waitForFunction(() => globalThis.harness.read().readCount === 2)
    assert.equal((await page.evaluate(() => globalThis.harness.read())).body, "QA-DRAFT-20260913")
  })
}

test("the captured content generation preserves a same-text edit after direct submission", async t => {
  const page = await mount(t, { body: "submitted" })
  await page.evaluate(() => globalThis.harness.beginClear())
  await page.getByRole("textbox", { name: "Draft" }).fill("")
  await page.getByRole("textbox", { name: "Draft" }).fill("submitted")
  await page.evaluate(() => globalThis.harness.accept())
  assert.equal((await page.evaluate(() => globalThis.harness.read())).body, "submitted")
})
async function finish(page: Page, value: unknown) {
  await page.evaluate(value => globalThis.harness.finish(0, value), value)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return page.evaluate(() => globalThis.harness.read())
}

for (const action of ["Clear", "Send"]) {
  test(`a stale durable GET cannot resurrect the ${action.toLowerCase()} consumer's emptied draft`, async t => {
    const page = await mount(t, { body: "durable A" })
    await page.getByRole("button", { name: action, exact: true }).click()
    const result = await finish(page, durable())
    assert.equal(result.body, "")
    assert.equal(result.writes.at(-1).draft.body, "", "explicit content removal still reaches the durable route")
  })
}
test("clearing an already empty composer is still newer intent than its pending GET", async t => {
  const page = await mount(t)
  await page.getByRole("button", { name: "Clear", exact: true }).click()
  assert.equal((await finish(page, durable())).body, "")
})
test("newer typed text survives a deferred durable draft", async t => {
  const page = await mount(t)
  await page.getByLabel("Draft").fill("newer B")
  const result = await finish(page, durable())
  assert.equal(result.body, "newer B")
  assert.equal(result.modelId, "codex:workspace-default")
})
test("an untouched empty composer restores durable text with its saved model and effort", async t => {
  const page = await mount(t)
  const result = await finish(page, durable())
  assert.equal(result.body, "durable A")
  assert.equal(result.modelId, "codex:saved-model")
  assert.equal(result.reasoning, "high")
  assert.equal(result.draft.workspaceRevision, "rev-saved")
})
test("a reference-only durable draft restores without requiring body text", async t => {
  const page = await mount(t)
  const result = await finish(page, durable({ body: "", references: [FILE_REFERENCE] }))
  assert.deepEqual(result.references, [FILE_REFERENCE])
})
const savedFile = (id: string, patch = {}) => ({ localId: `local-${id}`, id, batchId: "batch-saved", fileName: `${id}.png`, mimeType: "image/png", sizeBytes: 12, kind: "image", ...patch })
test("a saved draft comes back after a restart with its files, in the batch they were uploaded to", async t => {
  const page = await mount(t)
  const removedAttachments = { batchId: "batch-saved", ids: ["att_0"] }
  const result = await finish(page, durable({ attachments: [savedFile("att_1"), savedFile("att_2")], removedAttachments }))
  assert.equal(result.body, "durable A")
  assert.deepEqual(result.attachments.map((file: { id: string; status: string; previewUrl: string }) => [file.id, file.status, file.previewUrl]),
    [["att_1", "ready", "preview:workspace/att_1"], ["att_2", "ready", "preview:workspace/att_2"]])
  assert.equal(result.attachmentBatchId, "batch-saved")
  assert.deepEqual([result.draft.attachments.length, result.draft.attachmentBatchId, result.draft.removedAttachments], [2, "batch-saved", removedAttachments])
})
test("a saved draft that holds only files comes back", async t => {
  const page = await mount(t)
  const result = await finish(page, durable({ body: "", attachments: [savedFile("att_1")] }))
  assert.deepEqual([result.body, result.attachments.length, result.draft.attachments.length], ["", 1, 1])
})
test("a file the conversation already shows as sent does not come back into its box", async t => {
  const sent = { kind: "user", body: "Look at these files.", createdAt: "2026-09-09T10:00:01.000Z", attachments: [{ id: "att_1" }] }
  const page = await mount(t, { conversationId: "conv-1", conversation: { id: "conv-1", entries: [sent] } })
  const result = await finish(page, durable({ body: "", attachments: [savedFile("att_1"), savedFile("att_2")] }))
  assert.deepEqual(result.attachments.map((file: { id: string }) => file.id), ["att_2"])
})
test("newer typed text keeps the box: the saved files stay out of it", async t => {
  const page = await mount(t)
  await page.getByLabel("Draft").fill("newer B")
  const result = await finish(page, durable({ attachments: [savedFile("att_1")] }))
  assert.deepEqual([result.body, result.attachments.length], ["newer B", 0])
})
test("a model explicitly picked during hydration wins while untouched draft text restores", async t => {
  const page = await mount(t)
  await page.evaluate(() => globalThis.harness.model("codex:newer-model", "medium"))
  const result = await finish(page, durable())
  assert.equal(result.body, "durable A")
  assert.equal(result.modelId, "codex:newer-model")
  assert.equal(result.reasoning, "medium")
})
test("existing local draft content and newly added references remain authoritative", async t => {
  const page = await mount(t, { body: "local draft" })
  await page.evaluate(() => globalThis.harness.addReference("file:local.ts"))
  const result = await finish(page, durable({ references: ["file:old.ts"] }))
  assert.equal(result.body, "local draft")
  assert.deepEqual(result.references, ["file:local.ts"])
})
test("a cached local model remains authoritative when durable text restores", async t => {
  const page = await mount(t, { modelId: "codex:local-model", reasoningEffort: "medium", localModelOwned: true })
  const result = await finish(page, durable())
  assert.equal(result.body, "durable A")
  assert.equal(result.modelId, "codex:local-model")
  assert.equal(result.reasoning, "medium")
})
test("a legacy unbound edit retains its mode and words and never borrows a different global connection", async t => {
  const page = await mount(t)
  const result = await finish(page, durable({ modelId: "", needsScopedModelChoice: true, mode: "plan" }))
  assert.equal(result.body, "durable A")
  assert.equal(result.draft.mode, "plan")
  assert.equal(result.modelId, "")
})
test("a scoped model wins when .27 did not encode its Automatic connection in the draft", async t => {
  const page = await mount(t, { modelId: "codex:local-selection", localModelOwned: true })
  const result = await finish(page, durable({ modelId: "", needsScopedModelChoice: true }))
  assert.equal(result.modelId, "codex:local-selection")
})
test("a same-value model gesture during the read still owns its effort", async t => {
  const page = await mount(t, { modelId: "codex:saved-model", reasoningEffort: "low" })
  await page.evaluate(() => globalThis.harness.model("codex:saved-model", "low"))
  const result = await finish(page, durable())
  assert.equal(result.body, "durable A")
  assert.equal(result.reasoning, "low")
})
test("a stale read cannot hydrate the destination conversation", async t => {
  const page = await mount(t)
  await page.evaluate(() => globalThis.harness.switch())
  await page.waitForFunction(() => globalThis.harness.read().readCount === 2)
  assert.equal((await finish(page, durable())).body, "")
  await page.evaluate(value => globalThis.harness.finish(1, value), durable({ body: "destination draft" }))
  await page.waitForFunction(() => globalThis.harness.read().body === "destination draft")
})

for (const saved of [durable({ references: [FILE_REFERENCE] }), durable({ body: "", references: [FILE_REFERENCE] })]) {
  test(`background workspace revision preserves pending durable ${saved.body ? "body and references" : "references"}`, async t => {
    const page = await mount(t)
    await page.evaluate(() => globalThis.harness.backgroundRevision())
    await page.waitForFunction(() => globalThis.harness.read().draft.workspaceRevision.includes('11:00:00'))
    const result = await finish(page, saved)
    assert.equal(result.body, saved.body)
    assert.deepEqual(result.references, saved.references)
    assert.ok(result.writes.every(write => write.draft.body || write.draft.references.length), 'provisional metadata cannot overwrite saved content')
  })
}
test("model-only provisional changes cannot erase the saved server draft", async t => {
  const page = await mount(t)
  await page.evaluate(() => globalThis.harness.model("codex:newer-model", "medium"))
  assert.deepEqual(await page.evaluate(() => globalThis.harness.read().writes), [])
  const result = await finish(page, durable())
  assert.equal(result.body, "durable A")
  assert.equal(result.writes.at(-1).draft.body, "durable A")
  assert.equal(result.writes.at(-1).draft.modelId, "codex:newer-model")
})

test("returning to the same conversation cannot revive an earlier hydration generation", async t => {
  const page = await mount(t)
  await page.evaluate(() => globalThis.harness.switch())
  await page.waitForFunction(() => globalThis.harness.read().readCount === 2)
  await page.evaluate(() => globalThis.harness.switch('draft-new'))
  await page.waitForFunction(() => globalThis.harness.read().readCount === 3)
  assert.equal((await finish(page, durable({ body: 'stale first visit' }))).body, '')
  await page.evaluate(value => globalThis.harness.finish(2, value), durable({ body: 'current visit' }))
  await page.waitForFunction(() => globalThis.harness.read().body === 'current visit')
})

test("bug #4 (live register 9 Oct 2026): the local restore keeps the chips already on screen, uploads in flight and their batch included", async t => {
  const chip = (localId: string, patch: Record<string, unknown>) => ({
    localId, batchId: "batch-live", fileName: "image.png", mimeType: "image/png", sizeBytes: 4, kind: "image",
    previewUrl: null, previewText: null, error: null, ...patch,
  })
  // The conversation's chat state already shows two pasted images: one
  // uploaded, one still uploading. Nothing is saved for it yet, so the restore
  // used to REPLACE the strip with the empty saved copy -- and a fresh batch.
  const page = await mount(t, {
    navigation: true, modelId: "",
    attachments: [chip("uploaded", { id: "cwaa_1", status: "ready" }), chip("uploading", { id: null, status: "uploading" })],
    attachmentBatchId: "batch-live",
  })
  const result = await page.evaluate(() => globalThis.harness.read())
  assert.deepEqual(result.attachments.map((attachment: { localId: string; status: string }) => [attachment.localId, attachment.status]),
    [["uploaded", "ready"], ["uploading", "uploading"]], "the chips on screen survive the restore")
  assert.equal(result.attachmentBatchId, "batch-live", "a kept upload stays in the batch the server resolves it in")
  assert.equal(result.draft.attachmentBatchId, "batch-live")
})

// Live bug #1 (owner, 9 Oct 2026): "I send a prompt while the agent works, I go
// to another conversation, and when I come back to the SAME conversation the
// prompt I already sent is back in the box." The send cleared the box and the
// saved draft; a save of the words made before the send reached the durable
// store late, and the way back adopted the durable copy because the emptied
// draft looked exactly like "no draft".
async function settleRead(page: Page, index: number, value: unknown) {
  await page.waitForFunction(count => globalThis.harness.read().readCount > count, index)
  await page.evaluate(([index, value]) => globalThis.harness.finish(index, value), [index, value] as const)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return page.evaluate(() => globalThis.harness.read())
}
async function sendTypedWords(page: Page, words: string) {
  await page.getByRole("textbox", { name: "Draft" }).fill(words)
  const savedBeforeSend = (await page.evaluate(() => globalThis.harness.read())).draft.updatedAt as string
  await page.evaluate(() => globalThis.harness.beginClear())
  await page.evaluate(() => globalThis.harness.accept())
  return savedBeforeSend
}

test("live bug #1: a pre-send save that lands late does not bring the sent words back on return to the conversation", async t => {
  const page = await mount(t, { navigation: true, modelId: "" })
  await settleRead(page, 0, null)
  const savedBeforeSend = await sendTypedWords(page, "SENT WORDS")
  assert.equal((await page.evaluate(() => globalThis.harness.read())).body, "", "the send empties the box")
  await page.evaluate(() => globalThis.harness.switch())
  await settleRead(page, 1, null)
  await page.evaluate(() => globalThis.harness.switch("draft-new"))
  // The durable store still answers with the words as they were saved BEFORE
  // the send (the save that was in flight when Send was pressed).
  const result = await settleRead(page, 2, durable({ body: "SENT WORDS", updatedAt: savedBeforeSend }))
  assert.equal(result.body, "", "the composer of the same conversation stays empty")
  assert.equal(result.draft.body, "", "and so does its saved draft")
})

test("live bug #1 control: words typed and NOT sent still survive a trip to another conversation", async t => {
  const page = await mount(t, { navigation: true, modelId: "" })
  await settleRead(page, 0, null)
  await sendTypedWords(page, "SENT WORDS")
  await page.getByRole("textbox", { name: "Draft" }).fill("UNSENT WORDS")
  const typedAt = (await page.evaluate(() => globalThis.harness.read())).draft.updatedAt as string
  await page.evaluate(() => globalThis.harness.switch())
  await settleRead(page, 1, null)
  await page.evaluate(() => globalThis.harness.switch("draft-new"))
  const result = await settleRead(page, 2, durable({ body: "UNSENT WORDS", updatedAt: typedAt }))
  assert.equal(result.body, "UNSENT WORDS")
})

test("live bug #1 control: a saved draft NEWER than the send is still restored -- the newest revision wins", async t => {
  const page = await mount(t, { navigation: true, modelId: "" })
  await settleRead(page, 0, null)
  await sendTypedWords(page, "SENT WORDS")
  await page.evaluate(() => globalThis.harness.switch())
  await settleRead(page, 1, null)
  await page.evaluate(() => globalThis.harness.switch("draft-new"))
  const newer = new Date(Date.now() + 60_000).toISOString()
  const result = await settleRead(page, 2, durable({ body: "written after the send", updatedAt: newer }))
  assert.equal(result.body, "written after the send")
})

// Defect D (1.1.85.2, Windows and Linux): after an unclean exit (SIGTERM, crash)
// the local cache is empty and the conversation report is still loading when
// the composer opens. The local restore filled in the terminal default
// ("openai:gpt-4o-mini" here, 6-Astra in the app), and the durable restore then
// read that filled-in value as the conversation's own model: the app-wide last
// choice and the conversation's saved choice were both ignored for good.
const SOL_CHOICE = { connectionId: "0123456789abcdef0123456789abcdef", driverId: "codex", harnessId: "codex", modelId: "gpt-6-sol" }
const savedConversation = (patch = {}) => ({ id: "conv-saved", entries: [], modelId: "codex:gpt-6-sol", modelPreference: { modelChoice: SOL_CHOICE, reasoningEffort: "high" }, reasoningEffort: "high", ...patch })
async function settle(page: Page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return page.evaluate(() => globalThis.harness.read())
}
async function report(page: Page, value: unknown) {
  await page.evaluate(value => globalThis.harness.report(value), value)
  return settle(page)
}

test("defect D: with an empty local cache the filled-in default never hides the app-wide saved model", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved" })
  assert.equal((await page.evaluate(() => globalThis.harness.read())).modelId, "openai:gpt-4o-mini", "the composer first opens on the filled-in default")
  const result = await finish(page, null)
  assert.equal(result.modelId, "codex:app-default", "the durable app-wide choice replaces a model nobody chose")
  assert.equal(result.reasoning, "low")
})

test("defect D: the conversation's saved model wins when its report arrives after the composer opened", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved" })
  await finish(page, null)
  const result = await report(page, savedConversation())
  assert.equal(result.modelId, "codex:gpt-6-sol")
  assert.equal(result.reasoning, "high", "its effort comes back with it")
  assert.deepEqual(result.draft.modelChoice, SOL_CHOICE)
})

test("defect D: a report that lands during the durable read wins over the app-wide choice (legacy model id too)", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved" })
  await report(page, savedConversation({ modelPreference: undefined, reasoningEffort: "medium" }))
  const result = await finish(page, null)
  assert.equal(result.modelId, "codex:gpt-6-sol")
  assert.equal(result.reasoning, "medium")
})

test("defect D control: a model picked before the report arrives is never overridden", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved" })
  await page.evaluate(() => globalThis.harness.model("codex:picked-now", "low"))
  await finish(page, null)
  const result = await report(page, savedConversation())
  assert.equal(result.modelId, "codex:picked-now")
  assert.equal(result.reasoning, "low")
})

test("defect D control: a later model switch in the conversation is not undone by its next report", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved" })
  await finish(page, null)
  await report(page, savedConversation())
  await page.evaluate(() => globalThis.harness.model("codex:gpt-6-luna", "medium"))
  const result = await report(page, savedConversation({ reasoningEffort: "xhigh" }))
  assert.equal(result.modelId, "codex:gpt-6-luna")
  assert.equal(result.reasoning, "medium")
})

test("defect D control: a conversation whose report is already loaded opens on its own model", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved", conversation: savedConversation() })
  const result = await finish(page, null)
  assert.equal(result.modelId, "codex:gpt-6-sol")
  assert.equal(result.reasoning, "high")
})

test("defect D: New task opens on the durable app-wide last choice, not on the filled-in default (Q22)", async t => {
  const page = await mount(t, { navigation: true, modelId: "" })
  const result = await finish(page, null)
  assert.equal(result.modelId, "codex:app-default")
})

test("defect D control: New task keeps a model picked before the durable read answers", async t => {
  const page = await mount(t, { navigation: true, modelId: "" })
  await page.evaluate(() => globalThis.harness.model("codex:picked-now", "medium"))
  const result = await finish(page, null)
  assert.equal(result.modelId, "codex:picked-now")
  assert.equal(result.reasoning, "medium")
})

test("defect D: the production repair is mounted in this fixture", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved" })
  assert.equal(await page.evaluate(() => globalThis.defectDMounted), true)
})

// Defect D, rev 5 (17 Dec 2026): Sol came back as Astra after CLEAN closes too,
// intermittently. The saved choice was checked against a model list that was
// still loading, judged unavailable, and dropped for good.
test("defect D rev 5: a saved conversation choice checked before the model list loaded wins once the list offers it", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved", conversation: savedConversation(), restorable: false })
  assert.equal((await finish(page, null)).modelId, "codex:app-default", "until the list loads, the app-wide choice stands in")
  await page.evaluate(() => globalThis.harness.catalog(true))
  const result = await settle(page)
  assert.equal(result.modelId, "codex:gpt-6-sol")
  assert.equal(result.reasoning, "high")
})

test("defect D rev 5: New task's app-wide choice waits for the model list instead of being dropped", async t => {
  const page = await mount(t, { navigation: true, modelId: "", restorable: false, appUiState: { lastModelChoicePreference: { modelChoice: SOL_CHOICE, reasoningEffort: "medium" }, lastModelPreference: null } })
  assert.equal((await finish(page, null)).modelId, "openai:gpt-4o-mini")
  await page.evaluate(() => globalThis.harness.catalog(true))
  const result = await settle(page)
  assert.equal(result.modelId, "codex:gpt-6-sol")
  assert.equal(result.reasoning, "medium")
})

test("defect D rev 5 control: a choice the LOADED list truly lacks is never applied", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved", conversation: savedConversation(), restorable: false,
    appUiState: { lastModelChoicePreference: { modelChoice: SOL_CHOICE, reasoningEffort: "medium" }, lastModelPreference: null } })
  await finish(page, null)
  await page.evaluate(() => globalThis.harness.catalog(false))
  assert.equal((await settle(page)).modelId, "openai:gpt-4o-mini")
})

test("defect D rev 5 control: a model picked while the list loads is not replaced when it arrives", async t => {
  const page = await mount(t, { navigation: true, modelId: "", conversationId: "conv-saved", conversation: savedConversation(), restorable: false })
  await finish(page, null)
  await page.evaluate(() => globalThis.harness.model("codex:picked-now", "low"))
  await page.evaluate(() => globalThis.harness.catalog(true))
  assert.equal((await settle(page)).modelId, "codex:picked-now")
})
