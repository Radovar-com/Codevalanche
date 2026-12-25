import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("history keeps the exact offline or missing account binding until an explicit choice", async t => {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/codevalanche/session/codevalancheSessionStore": `
      const session = { authorized:false }
      exports.subscribeToCodevalancheSession = () => () => {}
      exports.getCodevalancheSessionSnapshot = exports.getCodevalancheSessionServerSnapshot = () => session
    `,
    "app/studio/_components/containers/studioDurableUiStateClient": "exports.flushPendingStudioDurableWrites=()=>{};exports.connectStudioWorkspaceStoredDraftsReader=()=>{}",
    "lib/localization/codevalancheStudioLocalization": "exports.translateCodevalancheStudio=key=>key",
  }, entry: `
    import React, { useRef, useState, useReducer } from "react"
    import { createRoot } from "react-dom/client"
    import { createInitialStudioState, studioReducer } from "@/app/studio/_state/studioReducer"
    import { useAgentChatComposerDraftHydration } from "@/app/studio/_components/containers/useAgentChatDraftContinuity"
    import { useStudioComposerDraft } from "@/app/studio/_components/containers/useStudioComposerDraft"
    import { readStoredComposerRunDraftState } from "@/app/studio/_components/containers/studioComposerDraftStorage"
    import { isAgentChatSelectedRunChoiceAvailable } from "@/app/studio/_components/containers/agentChatNativeDefaultSelection"
    import { resolveCodevalancheStudioModelSelection } from "@/app/studio/_components/codevalancheStudioResolvedModelSelection"
    import { canSubmitCodevalancheStudioComposerPrompt } from "@/app/studio/_components/codevalancheStudioComposerSubmitGate"

    const subject = {tenantId:"test", userId:"person"}
    const workspace = {id:"project", updatedAt:"2026-12-01T10:00:00Z"}
    const current = {connectionId:"online-b", driverId:"codex", harnessId:"codex", modelId:"fixture"}
    const row = {id:"codex:fixture", provider:"codex", label:"Fixture", modelChoice:current, providerStatus:"ready",
      harnessAvailability:[{harnessId:"codex",executable:true,reason:null}]}
    const options = [row]
    function App({id, saved, late}) {
      const [state,dispatch] = useReducer(studioReducer, null, () => createInitialStudioState({
        previewSession:null, chatModelOptions:options, selectedChatModelId:row.id
      }))
      const chat = state.chat
      const [effort,setEffort] = useState(null)
      const [loaded,setLoaded] = useState(!late)
      const activeConversationKey = "project:"+id
      const workspaceRevisionRef = useRef("revision")
      const draft = useStudioComposerDraft({storageSubject:subject,workspaceId:"project",conversationId:id,
        selectedWorkspace:workspace,workspaceRevisionRef,getDraftInputs:()=>({body:"",attachments:[],mode:"chat",
          attachmentBatchId:"batch",modelId:chat.selectedChatModelId,reasoningEffort:effort})})
      const modelPreference = {modelChoice:saved,reasoningEffort:"high"}
      const conversation = late === "paged" ? {entries:[],entryTotal:loaded ? 5 : 0,modelPreference}
        : loaded ? {entries:[{kind:"user",body:"Prior turn"}],modelPreference} : null
      useAgentChatComposerDraftHydration({...draft,chat,dispatch,activeConversationKey,activeConversationKeyRef:useRef(activeConversationKey),
        modelAuthorityIdentity:"test:person",isActiveConversationChatStateCurrent:true,workspaceRevisionRef,
        locallyRestoredComposerModelRef:useRef(false),setSelectedChatModelReasoning:setEffort,terminalDefaultChatModelId:row.id,
        input:{selectedWorkspace:workspace,conversationId:id,conversation,composerDraftStorageSubject:subject}})
      const captured = chat.selectedChatModelChoice
      const resolved = resolveCodevalancheStudioModelSelection({requestedModelId:chat.selectedChatModelId,options})
      const runnable = captured ? isAgentChatSelectedRunChoiceAvailable({choice:captured,options,resolved}) : resolved.runnable
      const allowed = canSubmitCodevalancheStudioComposerPrompt({promptText:"New turn",hasWorkspace:true,hasRunnableModel:runnable,
        nativePermissionReady:true,isSubmittingPrompt:false,isRunningAgent:false,hasUploadingAttachments:false,readOnlyReason:null})
      window.inspectDraft = () => readStoredComposerRunDraftState(subject,"project",id,"revision")?.draft.modelChoice
      window.loadReport = () => setLoaded(true)
      window.choose = () => {
        draft.patchActiveComposerDraft({modelId:row.id,modelChoice:current})
        dispatch({type:"chat/setSelectedRunModelChoice",choice:current,modelId:row.id})
      }
      return <output>{[id,loaded,chat.selectedChatModelId,captured?.connectionId ?? "-",effort ?? "-",allowed].join("/")}</output>
    }
    const root = createRoot(document.getElementById("root"))
    window.openThread = props => root.render(<App key={props.id} {...props}/>)
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const read = async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
    assert.deepEqual(errors, [])
    return page.locator("output").textContent({timeout:3000})
  }
  const local = {connectionId:"offline-a", driverId:"creator-local", harnessId:"codex", modelId:"fixture:7b"}
  const online = {connectionId:"online-a", driverId:"codex", harnessId:"codex", modelId:"fixture"}
  for (const saved of [local, online]) {
    for (const late of [false, true, "paged"]) {
      const id = saved.connectionId + "-" + late
      await page.evaluate(props => (window as any).openThread(props), { id, saved, late })
      if (late) {
        await read()
        await page.evaluate(() => (window as any).loadReport())
      }
      assert.equal(await read(), [id,true,saved.driverId+":"+saved.modelId,saved.connectionId,"high",false].join("/"))
      assert.deepEqual(await page.evaluate(() => (window as any).inspectDraft()), saved)
      await page.evaluate(() => (window as any).choose())
      assert.equal(await read(), id+"/true/codex:fixture/online-b/high/true")
    }
  }
  await page.evaluate(saved => (window as any).openThread({id:"manual", saved, late:true}), local)
  await read()
  await page.evaluate(() => (window as any).choose())
  await read()
  await page.evaluate(() => (window as any).loadReport())
  assert.equal(await read(), "manual/true/codex:fixture/online-b/-/true")
  assert.deepEqual(errors, [])
})
