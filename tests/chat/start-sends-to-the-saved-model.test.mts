import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Windows, 23 Dec 2026, 5 of 5: Enter as the app opens. The list arrived, the default model took the composer for
// 80 ms, the held message left for it (another agent, another account), and then the saved model came up.
async function open(t: import("node:test").TestContext) {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/codevalanche/session/codevalancheSessionStore": `
      const session = { authorized:true, status:"authenticated", session:{tenantId:"test",userId:"person"} }
      exports.subscribeToCodevalancheSession = () => () => {}
      exports.getCodevalancheSessionSnapshot = exports.getCodevalancheSessionServerSnapshot = () => session
      exports.beginCodevalancheSessionBoundRequest = () => 1
      exports.mayCodevalancheSessionBoundRequestPublish = () => true
    `,
    "app/studio/_components/containers/studioDurableUiStateClient": `module.exports=new Proxy({
      fetchStudioAppUiState:()=>new Promise(resolve=>{window.answerSaved=resolve}), fetchStudioWorkspaceComposerDraft:async()=>null
    },{get:(own,key)=>own[key]??(()=>{})})`,
    // The boot's request budget opens when a prompt can be sent, as in the app.
    "lib/ui/codevalancheStudioBackgroundReads": "exports.runAfterCodevalancheStudioBootAdmission=read=>new Promise(resolve=>{window.admit=()=>resolve(read())})",
    "lib/localization/codevalancheStudioLocalization": "exports.translateCodevalancheStudio=key=>key",
  }, entry: `
    import React, { useRef, useState, useReducer } from "react"
    import { createRoot } from "react-dom/client"
    import { createInitialStudioState, studioReducer } from "@/app/studio/_state/studioReducer"
    import { useAgentChatComposerDraftHydration } from "@/app/studio/_components/containers/useAgentChatDraftContinuity"
    import { useStudioComposerDraft } from "@/app/studio/_components/containers/useStudioComposerDraft"
    import { resolveCodevalancheStudioModelSelection } from "@/app/studio/_components/codevalancheStudioResolvedModelSelection"
    import { canSubmitCodevalancheStudioComposerPrompt, explainCodevalancheStudioComposerSubmitBlock } from "@/app/studio/_components/codevalancheStudioComposerSubmitGate"
    import { useCodevalancheStudioComposerHeldSend } from "@/app/studio/_components/useCodevalancheStudioComposerBootMilestones"
    crypto.randomUUID ??= () => "00000000-0000-4000-8000-" + String(Math.random()).slice(2, 14).padEnd(12, "0")
    const subject = {tenantId:"test", userId:"person"}
    const workspace = {id:"project", updatedAt:"2026-12-01T10:00:00Z"}
    const row = (id, driverId, harnessId, modelId, connectionId) => ({id, provider:driverId, label:id, modelChoice:{connectionId,driverId,harnessId,modelId},
      providerStatus:"ready", harnessAvailability:[{harnessId,executable:true,reason:null}]})
    const first = row("codex:first","codex","codex","first","account-codex"), haiku = row("anthropic-cli:claude-haiku-4-5","anthropic-cli","claude-code","claude-haiku-4-5","account-claude")
    window.lists = {all:[first,haiku], partial:[first]}
    window.seen = []; window.sent = []; window.said = []
    function App() {
      const [state,dispatch] = useReducer(studioReducer, null, () => createInitialStudioState({previewSession:null,chatModelOptions:[],selectedChatModelId:"",chatModelsStatus:"loading"}))
      const chat = state.chat, id = "draft-new", activeConversationKey = "project:"+id
      const [effort,setEffort] = useState(null)
      const form = useRef(null), workspaceRevisionRef = useRef("revision")
      const draft = useStudioComposerDraft({storageSubject:subject,workspaceId:"project",conversationId:id,selectedWorkspace:workspace,workspaceRevisionRef,
        getDraftInputs:()=>({body:chat.agentPrompt,attachments:[],mode:"chat",attachmentBatchId:"batch",modelId:chat.selectedChatModelId,reasoningEffort:effort})})
      const terminalDefaultChatModelId = chat.chatModelOptions[0]?.id ?? null
      const { isReadingSavedModel } = useAgentChatComposerDraftHydration({...draft,chat,dispatch,activeConversationKey,activeConversationKeyRef:useRef(activeConversationKey),
        modelAuthorityIdentity:"test:person",isActiveConversationChatStateCurrent:true,workspaceRevisionRef,locallyRestoredComposerModelRef:useRef(false),
        setSelectedChatModelReasoning:setEffort,terminalDefaultChatModelId,input:{selectedWorkspace:workspace,conversationId:id,conversation:null,composerDraftStorageSubject:subject}}) ?? {}
      const model = resolveCodevalancheStudioModelSelection({requestedModelId:chat.selectedChatModelId,options:chat.chatModelOptions})
      const gate = promptText => ({promptText,hasWorkspace:true,hasRunnableModel:model.runnable,nativePermissionReady:true,isSubmittingPrompt:false,isRunningAgent:false,
        hasUploadingAttachments:false,hasReadyAttachment:false,readOnlyReason:null,blockingNotice:null})
      const block = promptText => explainCodevalancheStudioComposerSubmitBlock({...gate(promptText),modelsLoading:isReadingSavedModel||chat.chatModelsStatus==="loading",modelReason:null})
      const hold = useCodevalancheStudioComposerHeldSend({workspaceId:"project",pendingAttachments:[],conversationId:id,agentPrompt:chat.agentPrompt,canSubmitPrompt:canSubmitCodevalancheStudioComposerPrompt(gate(chat.agentPrompt)),
        isRunningAgent:false,isSubmittingPrompt:false,composerFormRef:form,shownChoice:{modelId:chat.selectedChatModelId,choice:model.option?.modelChoice,noModelOfItsOwn:true},
        readComposerSubmitBlock:block,explainComposerSubmitBlock:text=>block(text)?.key??null,onComposerValidationError:key=>window.said.push(key)})
      if (window.seen.at(-1) !== chat.selectedChatModelId) window.seen.push(chat.selectedChatModelId)
      window.type = prompt => dispatch({type:"chat/setPrompt",prompt})
      window.list = (name,status="live") => dispatch({type:"chat/setModelDiscovery",models:window.lists[name],status,defaultModelId:""})
      if (canSubmitCodevalancheStudioComposerPrompt(gate("x"))) window.admit?.()
      return <form ref={form} onSubmit={event=>{event.preventDefault(); if (canSubmitCodevalancheStudioComposerPrompt(gate(chat.agentPrompt))) window.sent.push(chat.selectedChatModelId); else if (!hold(chat.agentPrompt)) window.said.push(block(chat.agentPrompt)?.key)}}>
        <button>Send</button></form>
    }
    createRoot(document.getElementById("root")).render(<App/>)
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const run = async (step: string) => { await page.evaluate(step); await frame() }
  t.after(() => assert.deepEqual(errors, []))
  await run(`type("First words")`)
  return { run, press: () => run(`document.querySelector("form").requestSubmit()`),
    read: () => page.evaluate(() => { const { seen, sent, said } = window as any; return { seen: seen.filter(Boolean), sent, said } }) }
}
const saved = `answerSaved({lastModelPreference:{modelId:"anthropic-cli:claude-haiku-4-5",reasoningEffort:null}})`

test("Enter as the app opens goes to the saved model, and the default never shows", async t => {
  const { run, press, read } = await open(t)
  await press()
  await run(`list("all")`)
  assert.deepEqual(await read(), { seen: [], sent: [], said: [] }, "the list is here, the saved model is not: nothing leaves")
  await run(saved)
  assert.deepEqual(await read(), { seen: ["anthropic-cli:claude-haiku-4-5"], sent: ["anthropic-cli:claude-haiku-4-5"], said: [] })
})

test("Enter once the list is here, the saved model still being read, waits for it too", async t => {
  const { run, press, read } = await open(t)
  await run(`list("all")`)
  await press()
  assert.deepEqual(await read(), { seen: [], sent: [], said: [] })
  await run(saved)
  assert.deepEqual((await read()).sent, ["anthropic-cli:claude-haiku-4-5"])
})

test("a person who never chose a model opens on the default, and the held message takes it", async t => {
  const { run, press, read } = await open(t)
  await press()
  await run(`list("all")`)
  await run(`answerSaved({lastModelPreference:null,lastModelChoicePreference:null})`)
  assert.deepEqual(await read(), { seen: ["codex:first"], sent: ["codex:first"], said: [] })
})

test("a saved model that cannot be read, or is not offered yet, is never replaced by another", async t => {
  const failed = await open(t)
  await failed.press()
  await failed.run(`list("all")`)
  await failed.run(`answerSaved(null)`)
  assert.deepEqual((await failed.read()).sent, [])
  assert.deepEqual((await failed.read()).seen, [], "the person chooses")
  const late = await open(t)
  await late.press()
  await late.run(`list("partial")`)
  await late.run(`answerSaved({lastModelChoicePreference:{modelChoice:lists.all[1].modelChoice,reasoningEffort:null}})`)
  assert.deepEqual(await late.read(), { seen: ["anthropic-cli:claude-haiku-4-5"], sent: [], said: [] }, "its own name, not yet able to run")
  await late.run(`list("all")`)
  assert.deepEqual((await late.read()).sent, ["anthropic-cli:claude-haiku-4-5"], "it comes back when its account answers")
})
