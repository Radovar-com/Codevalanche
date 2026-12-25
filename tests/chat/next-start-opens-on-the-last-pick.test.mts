import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// 23 Dec 2026: a pick from the connected accounts was saved on the PC only. This window's own copy, the one
// the next start opens on, still held the model picked before it: that name was shown, another agent was chosen.
test("a pick from a connected account replaces the copy the next start opens on", async t => {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "app/studio/_components/containers/studioDurableUiStateClient": "module.exports=new Proxy({},{get:()=>()=>{}})",
    "lib/localization/codevalancheStudioLocalization": "exports.translateCodevalancheStudio=key=>key;exports.createCodevalancheStudioMessage=key=>({key})",
  }, entry: `
    import { createAgentChatModelSelectionHandlers } from "@/app/studio/_components/containers/agentChatModelSelectionActions"
    import { listAgentChatConfiguredPickerRows } from "@/app/studio/_components/containers/agentChatNativeDefaultSelection"
    import { readStoredAppModelPreference, writeStoredAppModelPreference } from "@/app/studio/_components/containers/studioComposerDraftStorage"
    const at = {connectionId:"b".repeat(32), driverId:"codex", harnessId:"codex"}
    const automatic = {kind:"agent_default", ...at}, exact = {...at, modelId:"gpt-b"}
    const inventory = {entries:[{...at, kind:"managed", label:"Codex", modelSelection:{availability:"available",kind:"agent_default",choice:automatic},
      modelReferences:[{modelId:"codex:gpt-b",label:"GPT B",choice:exact}]}]}
    const rows = listAgentChatConfiguredPickerRows(inventory)
    const none = () => {}
    const handlers = createAgentChatModelSelectionHandlers({input:{selectedWorkspace:{id:"project"},conversationId:"draft-new",setError:none},
      chat:{chatConfiguredConnectionInventory:inventory,chatModelOptions:[]},activeConversationKey:"project:draft-new",chatModelAccountSelections:{},chatModelHarnessSelections:{},
      rejectStaleModelAuthorityAction:()=>false,hasCurrentModelAuthority:()=>true,patchActiveComposerDraft:none,resolvers:{},dispatch:none,setSelectedChatModelReasoning:none})
    window.pick = named => {
      writeStoredAppModelPreference({modelId:"anthropic-cli:claude-haiku-4-5",reasoningEffort:null})
      const row = rows.find(row => row.automatic === !named)
      const taken = handlers.handleSelectChatRunModelChoice(row.choice, row.modelId)
      return [taken, readStoredAppModelPreference()?.modelId ?? null]
    }
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const pick = (named: boolean) => page.evaluate(named => (window as any).pick(named), named)
  assert.deepEqual(await pick(true), [true, "codex:gpt-b"])
  assert.deepEqual(await pick(false), [true, null], "Automatic names no model: nothing older is shown in its place")
  assert.deepEqual(errors, [])
})
