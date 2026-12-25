import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { resolveCodevalancheFirstRunComposerBinding } from "../app/studio/_components/onboarding/useCodevalancheFirstRunComposerBinding.ts"
import { mountMotionRegression } from "./_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "./_helpers/codevalancheChromiumComponentBundle.mts"
import { createInitialStudioChatState, reduceStudioChat } from "../app/studio/_state/studioChatSlice.ts"
import { applyAgentChatModelSelectionDecision, selectAgentChatModel } from "../app/studio/_components/containers/agentChatModelSelection.ts"

function actualEffect(file: string, contains: string): string {
  const text = readFileSync(new URL("../" + file, import.meta.url), "utf8"), tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found = ""
  const visit = (node: ts.Node) => { if (ts.isCallExpression(node) && node.expression.getText(tree) === "useEffect" && node.getText(tree).includes(contains)) found = node.getText(tree); ts.forEachChild(node, visit) }
  visit(tree); assert.ok(found, "the exact product effect must still exist")
  return ts.transpileModule(found, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}
test("read-only incoming catalog cannot apply a first-run account/harness binding; ordinary explicit token still works", () => {
  const choice = { driverId: "openai", modelId: "cloud", connectionId: "openai-A", harnessId: "codex" }
  const option = { id: "openai:cloud", label: "Cloud", provider: "openai", providerStatus: "ready", modelChoice: choice,
    harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }] }
  const accounts = Object.freeze({ anthropic: "retained-account" }), harnesses = Object.freeze({ anthropic: "claude-code" })
  const input: any = { raw: JSON.stringify({ workspaceId: "workspace", conversationId: "draft-new", prompt: "draft", expiresAtMs: 1000,
    modelBinding: { modelId: option.id, modelChoice: choice } }), workspaceId: "workspace", conversationId: "draft-new", options: [option], connections: [], accounts, harnesses, nowMs: 1 }
  const readonly = resolveCodevalancheFirstRunComposerBinding({ ...input, readOnlyCatalog: true })
  assert.equal(readonly.accounts, accounts); assert.equal(readonly.harnesses, harnesses)
  const explicit = resolveCodevalancheFirstRunComposerBinding(input)
  assert.equal(explicit.accounts.openai, "openai-A"); assert.equal(explicit.harnesses.openai, "codex")
})
test("actual terminal-default effect and voice selection effect do not pick from a read-only catalog", () => {
  const defaults = actualEffect("app/studio/_components/containers/useAgentChatDraftContinuity.ts", "modelId: terminalDefaultChatModelId")
  const voice = actualEffect("app/studio/_components/containers/useAgentChatVoiceModelReport.ts", "onSelectedVoiceModelChange?.")
  const defaultEffect = new Function("useEffect", "isActiveConversationChatStateCurrent", "chat", "composerDraftRef", "locallyRestoredComposerModelRef", "terminalDefaultChatModelId", "dispatch", "unresolvedAutomaticScope", "activeConversationKey", `const mayOpenOnDefaultModel = true;${defaults}`)
  for (const readOnly of [true, false]) {
    const actions: unknown[] = [], voices: unknown[] = []
    defaultEffect((run: () => void) => run(), true, { chatModelsStatus: "live", chatModelOptions: [], selectedChatModelId: "", chatModelsReadOnlyPresentation: readOnly },
      { current: { modelId: "" } }, { current: false }, "codex:default", (action: unknown) => actions.push(action), { current: null }, "conversation")
    assert.equal(actions.length, readOnly ? 0 : 1)
    new Function("useEffect", "isActiveConversationChatStateCurrent", "input", "selectedChatModelId", "chat", "voiceSelectionIntent", voice)(
      (run: () => void) => run(), true, { selectedWorkspace: { id: "workspace" }, conversationId: "conversation", onSelectedVoiceModelChange: (value: unknown) => voices.push(value) },
      null, { chatModelsReadOnlyPresentation: readOnly }, { current: null })
    assert.equal(voices.length, readOnly ? 0 : 1)
  }
  const restoredActions: unknown[] = []
  defaultEffect((run: () => void) => run(), true, { chatModelsStatus: "live", chatModelOptions: [], selectedChatModelId: "", chatModelsReadOnlyPresentation: false },
    { current: { modelId: "" } }, { current: true }, "codex:default", (action: unknown) => restoredActions.push(action), { current: null }, "conversation")
  assert.deepEqual(restoredActions, [], "the real locally-restored ref also blocks automatic terminal selection before the restore dispatch renders")
})

test("actual picker intent after read-only publication notifies voice while metadata withdrawal and late resolution remain silent", () => {
  const voice = actualEffect("app/studio/_components/containers/useAgentChatVoiceModelReport.ts", "onSelectedVoiceModelChange?.")
  const option = (name: string) => ({ id: "codex:" + name, label: name, provider: "codex", providerStatus: "ready" as const })
  let state: any = { chat: { ...createInitialStudioChatState({ selectedChatModelId: "codex:A" }), chatModelOptions: [option("A"), option("B")],
    isRunningAgent: true, agentPrompt: "untouched draft", pendingPrompt: { body: "retained accepted request" } } }
  const calls: any[] = [], voiceSelectionIntent = { current: null }, input = { selectedWorkspace: { id: "workspace" }, conversationId: "A",
    onSelectedVoiceModelChange: (value: unknown) => calls.push(value) }
  const effect = new Function("useEffect", "isActiveConversationChatStateCurrent", "input", "selectedChatModelId", "chat", "voiceSelectionIntent", voice)
  let previousDependencies: readonly unknown[] | null = null
  const runChangedEffect = (run: () => void, dependencies: readonly unknown[]) => {
    const changed = !previousDependencies || dependencies.some((value, index) => !Object.is(value, previousDependencies![index]))
    previousDependencies = dependencies
    if (changed) run()
  }
  const render = (current = true) => effect(runChangedEffect, current, input,
    state.chat.chatModelOptions.find((model: any) => model.id === state.chat.selectedChatModelId)?.id ?? null, state.chat, voiceSelectionIntent)
  const publish = (models: any[]) => { state = reduceStudioChat(state, { type: "chat/adoptModelCatalogPresentation", models, status: "live", fallbackReason: null }); render() }
  const choose = (modelId: string) => {
    const decision = selectAgentChatModel({ modelId, models: state.chat.chatModelOptions, currentModelId: state.chat.selectedChatModelId, currentReasoning: null })
    applyAgentChatModelSelectionDecision({ decision, selectModelId: value => { state = reduceStudioChat(state, { type: "chat/setSelectedModelId", modelId: value }) },
      setReasoningEffort: () => {}, patchComposerDraft: () => {}, recordNotice: () => {} })
    render()
  }
  render(); assert.equal(calls.at(-1).modelId, "codex:A"); calls.length = 0
  const original = state.chat
  publish([option("A"), option("B")])
  assert.deepEqual(calls, [])
  for (const key of ["selectedChatModelId", "isRunningAgent", "agentPrompt", "pendingPrompt"]) assert.equal(state.chat[key], original[key], key)
  choose("codex:B")
  assert.deepEqual(calls, [{ workspaceId: "workspace", conversationId: "A", modelId: "codex:B" }], "a real explicit picker decision must reach voice after a Settings publication")
  assert.equal(state.chat.chatModelsReadOnlyPresentation, true, "voice intent must not re-enable automatic selection gates")
  calls.length = 0
  publish([option("A")]); publish([option("A"), option("B")]); assert.deepEqual(calls, [], "metadata withdrawal/reappearance is not a picker gesture")
  choose("codex:C"); publish([option("C")]); assert.deepEqual(calls, [], "a previously unavailable intent is not replayed by metadata")
  input.conversationId = "B"; render(false); assert.deepEqual(calls, [], "previous conversation state cannot publish")
  render(true)
  assert.deepEqual(calls, [{ workspaceId: "workspace", conversationId: "B", modelId: "codex:C" }], "current scope adoption can publish its own valid persisted intent")
  assert.equal(state.chat.chatModelsReadOnlyPresentation, true)
  assert.equal(state.chat.isRunningAgent, true)
  assert.equal(state.chat.pendingPrompt, original.pendingPrompt)
  calls.length = 0
  choose(""); choose("auto")
  assert.deepEqual(calls, [], "empty or absent auto rows do not guess a voice model")
  const auto = { id: "auto", label: "Automatic", provider: "auto" }
  publish([option("C"), auto]); assert.deepEqual(calls, [], "later metadata cannot replay the previously unavailable auto intent")
  choose("codex:C"); choose("auto")
  assert.deepEqual(calls.map(value => value.modelId), ["codex:C", "auto"], "an explicit pick can notify only its actual currently resolved row")
  assert.equal(state.chat.chatModelsReadOnlyPresentation, true)
  calls.length = 0
  publish([option("C")]); publish([option("C"), auto]); assert.deepEqual(calls, [])
  state = reduceStudioChat(state, { type: "chat/setModelDiscovery", models: [option("C"), auto], status: "live", fallbackReason: null }); render()
  assert.equal(state.chat.chatModelsReadOnlyPresentation, false, "only the existing ordinary discovery clears its catalog provenance")
  assert.deepEqual(calls, [{ workspaceId: "workspace", conversationId: "B", modelId: "auto" }], "ordinary discovery voice behavior is unchanged")
})
test("mounted retired-model successor does not change a read-only selection and resumes ordinary behavior afterward", async t => {
  const { page, errors } = await mountMotionRegression(t, { stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {useAgentChatRetiredModelSuccessor} from '@/app/studio/_components/containers/useAgentChatRetiredModelSuccessor';
    import {buildCodevalancheHarnessAvailability} from '@/lib/ai/codevalancheHarnessExecutability';
    const availability=buildCodevalancheHarnessAvailability({packaged:false,entries:[{harnessId:'claude-code',executable:true,reason:null}]},'anthropic-cli');
    const option={id:'claude:claude-sonnet-5-5',label:'Sonnet5.5',provider:'anthropic-cli',providerStatus:'ready',modelChoice:{connectionId:'claude:default',driverId:'anthropic-cli',modelId:'claude-sonnet-5-5',harnessId:'claude-code'},harnessAvailability:availability};
    window.__selections=[];function App(){const[readonly,setReadonly]=React.useState(true);window.__normal=()=>setReadonly(false);
      useAgentChatRetiredModelSuccessor({isCurrent:true,conversationKey:'conversation',status:'live',selectedModelId:'claude:claude-sonnet-5',options:[option],connections:[],readOnlyCatalog:readonly,
        selectModel:id=>{window.__selections.push(id);return true},announce:()=>{}});return <output>{readonly?'readonly':'normal'}</output>;
    }createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
  ` })
  t.after(() => assert.deepEqual(errors, []))
  await page.waitForTimeout(30); assert.deepEqual(await page.evaluate(() => (window as any).__selections), [])
  await page.evaluate(() => (window as any).__normal())
  await page.waitForFunction(() => (window as any).__selections.length === 1)
  assert.deepEqual(await page.evaluate(() => (window as any).__selections), ["claude:claude-sonnet-5-5"])
})
