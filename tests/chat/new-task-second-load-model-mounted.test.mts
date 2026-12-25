import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// N43 (23 Dec 2026): a project just created, nothing chosen anywhere: every full load of its New task opens on a model that can run.
test("the second full load of an untouched New task keeps a model when nothing was ever chosen", async t => {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/codevalanche/session/codevalancheSessionStore": `
      const session = { authorized:false }
      exports.subscribeToCodevalancheSession = () => () => {}
      exports.getCodevalancheSessionSnapshot = exports.getCodevalancheSessionServerSnapshot = () => session
    `,
    "app/studio/_components/containers/studioDurableUiStateClient": "module.exports=new Proxy({},{get:()=>value=>value})",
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

    // The test origin is not a secure one.
    crypto.randomUUID ??= () => "00000000-0000-4000-8000-" + String(Math.random()).slice(2, 14).padEnd(12, "0")
    const subject = {tenantId:"test", userId:"person"}
    const workspace = {id:"project", updatedAt:"2026-12-01T10:00:00Z"}
    const choice = {connectionId:"online-b", driverId:"codex", harnessId:"codex", modelId:"fixture"}
    const row = {id:"codex:fixture", provider:"codex", label:"Fixture", modelChoice:choice, providerStatus:"ready",
      harnessAvailability:[{harnessId:"codex",executable:true,reason:null}]}
    const options = [row, {...row, id:"codex:other", modelChoice:{...choice, modelId:"other"}}]
    function App({id}) {
      const [state,dispatch] = useReducer(studioReducer, null, () => createInitialStudioState({
        previewSession:null, chatModelOptions:options, selectedChatModelId:row.id, chatModelsStatus:"live"
      }))
      const chat = state.chat
      const [effort,setEffort] = useState(null)
      const activeConversationKey = "project:"+id
      const workspaceRevisionRef = useRef("revision")
      const draft = useStudioComposerDraft({storageSubject:subject,workspaceId:"project",conversationId:id,
        selectedWorkspace:workspace,workspaceRevisionRef,getDraftInputs:()=>({body:"",attachments:[],mode:"chat",
          attachmentBatchId:"batch",modelId:chat.selectedChatModelId,reasoningEffort:effort})})
      useAgentChatComposerDraftHydration({...draft,chat,dispatch,activeConversationKey,activeConversationKeyRef:useRef(activeConversationKey),
        modelAuthorityIdentity:"test:person",isActiveConversationChatStateCurrent:true,workspaceRevisionRef,
        locallyRestoredComposerModelRef:useRef(false),setSelectedChatModelReasoning:setEffort,terminalDefaultChatModelId:row.id,
        input:{selectedWorkspace:workspace,conversationId:id,conversation:null,composerDraftStorageSubject:subject}})
      const resolved = resolveCodevalancheStudioModelSelection({requestedModelId:chat.selectedChatModelId,options})
      const allowed = canSubmitCodevalancheStudioComposerPrompt({promptText:"New turn",hasWorkspace:true,hasRunnableModel:resolved.runnable,
        nativePermissionReady:true,isSubmittingPrompt:false,isRunningAgent:false,hasUploadingAttachments:false,readOnlyReason:null})
      window.write = () => draft.patchActiveComposerDraft({body:"Words", modelId:"codex:other"})
      return <output>{[chat.selectedChatModelId || "Select model",allowed].join("/")}</output>
    }
    const root = createRoot(document.getElementById("root"))
    // A new key is a full load: fresh component and chat state, the same browser storage.
    window.load = key => root.render(<App key={key} id="draft-new"/>)
    window.stored = () => readStoredComposerRunDraftState(subject,"project","draft-new","revision")?.draft.modelId
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const load = async (key: number) => {
    await page.evaluate(key => (window as any).load(key), key)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
    return page.locator("output").textContent({ timeout: 3000 })
  }
  assert.equal(await load(1), "codex:fixture/true")
  assert.equal(await page.evaluate(() => (window as any).stored()), "codex:fixture", "the first load saves its filled-in model")
  assert.equal(await load(2), "codex:fixture/true")
  assert.equal(await load(3), "codex:fixture/true")
  // Words written with a model still own that model.
  await page.evaluate(() => (window as any).write())
  assert.equal(await load(4), "codex:other/true")
  assert.deepEqual(errors, [])
})
