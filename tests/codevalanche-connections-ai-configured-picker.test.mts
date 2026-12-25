import { isDurableDraftAlreadySent } from "../app/studio/_components/containers/agentChatDurableDraftAlreadySent.ts"
import assert from "node:assert/strict"
import { draftContinuityModelProvenanceScope, draftContinuityModelProvenanceSource } from "./helpers/draftContinuityModelProvenance.mts"
import test from "node:test"
import * as selection from "../app/studio/_components/containers/agentChatNativeDefaultSelection.ts"
import { addCodevalancheConfiguredKeyModels } from "../lib/desktop/codevalancheDesktopConfiguredKeyModels.ts"

test("an OpenAI key does not borrow the saved Codex account's private model list", () => {
  const answer = {
    models: [
      { id:"codex:gpt-7-base", provider:"codex", connections:[{isActive:true}] },
      { id:"codex:gpt-7-extra", provider:"codex", connections:[{isActive:false}] },
      { id:"openai:gpt-6", provider:"openai", providerStatus:"ready",
        modelChoice:{driverId:"openai", harnessId:"codex", modelId:"gpt-6"},
        harnessAvailability:[{harnessId:"codex",executable:true}] },
    ],
    configuredConnectionInventory:{ entries:[{ kind:"api_key", driverId:"openai",
      modelReferences:["openai:gpt-7-base","openai:gpt-7-extra"].map(modelId => ({ modelId, source:"live-discovery" })) }] },
  }
  addCodevalancheConfiguredKeyModels(answer as unknown as Parameters<typeof addCodevalancheConfiguredKeyModels>[0])
  assert.deepEqual(answer.models.filter(row => row.provider === "openai").map(row => row.id), ["openai:gpt-6", "openai:gpt-7-base"])
})

const a = "cvconn_65487525-1420-43ac-8bc3-909a53dad001"
const b = "cvconn_65487525-1420-43ac-8bc3-909a53dad002"
const automatic = { kind:"agent_default", connectionId:a,driverId:"codex",harnessId:"codex" }
const ref = (id:string,cid=a)=>({modelId:`codex:${id}`,label:id,source:"native",scope:"connection",choice:{connectionId:cid,driverId:"codex",harnessId:"codex",modelId:id,options:{nativeSourceRef:"ns1_"+"a".repeat(64)}}})
const entry = {connectionId:a,label:"Own account",driverId:"codex",harnessId:"codex",legacyConnectionId:"a".repeat(32),modelSelection:{kind:"agent_default",availability:"available",choice:automatic,effectiveModelId:null},modelReferences:[ref("first"),ref("unknown-hidden"),ref("second")],modelPresentation:{modelOrder:["codex:second"],hiddenModelIds:["codex:unknown-hidden"]}}
test("configured picker lists real Automatic before own ordered exact references and respects unknown hidden IDs",()=>{
  assert.equal(typeof selection.listAgentChatConfiguredPickerRows,"function")
  const rows=selection.listAgentChatConfiguredPickerRows({entries:[entry]} as never)
  assert.equal(rows.length,3); assert.equal(Object.hasOwn(rows[0],"modelId"),false)
  assert.deepEqual(rows[0].choice,automatic)
  assert.deepEqual(rows.slice(1).map(row=>row.modelId),["codex:second","codex:first"])
  assert.equal(rows.every(row=>row.choice.connectionId===a),true)
})
test("Gemini Automatic stays its genuine exact alias and foreign reference bindings are never offered",()=>{
  const choice={connectionId:b,driverId:"gemini",harnessId:"gemini-cli",modelId:"auto",options:{nativeSourceRef:"ns1_"+"b".repeat(64)}}
  assert.equal(typeof selection.listAgentChatConfiguredPickerRows,"function")
  const rows=selection.listAgentChatConfiguredPickerRows({entries:[{...entry,connectionId:b,driverId:"gemini",harnessId:"gemini-cli",modelSelection:{kind:"native_alias",availability:"available",choice,effectiveModelId:null},modelReferences:[ref("foreign",a)]}]} as never)
  assert.equal(rows.length,1);assert.equal(rows[0].modelId,"gemini:auto");assert.deepEqual(rows[0].choice,choice)
})
test("new tasks retain explicit canonical app models unless that same connection has an explicit future preference",()=>{
  assert.equal(typeof selection.resolveAgentChatConfiguredInitialSelection,"function")
  const app={modelChoice:ref("first").choice,reasoningEffort:null}
  assert.deepEqual(selection.resolveAgentChatConfiguredInitialSelection({inventory:{entries:[entry]},preference:app} as never),app)
  const future={modelChoice:automatic,reasoningEffort:null}
  assert.deepEqual(selection.resolveAgentChatConfiguredInitialSelection({inventory:{entries:[{...entry,modelPresentation:{...entry.modelPresentation,selection:future}}]},preference:app} as never),future)
})
test("terminal native default inference needs a unique actual legacy account and never collapses two profiles of one subject",()=>{
  assert.equal(typeof selection.resolveAgentChatConfiguredInitialSelection,"function")
  const input={terminalModelId:"codex:first",terminalChoice:{...ref("first").choice,connectionId:"a".repeat(32)},inventory:{entries:[entry]}}
  assert.deepEqual(selection.resolveAgentChatConfiguredInitialSelection(input as never),{modelChoice:automatic,reasoningEffort:null})
  assert.equal(selection.resolveAgentChatConfiguredInitialSelection({...input,inventory:{entries:[entry,{...entry,connectionId:b,modelSelection:{...entry.modelSelection,choice:{...automatic,connectionId:b}}}]}} as never),null)
})

test("7 configured picker replaces only the same unique legacy connection binding", () => {
  const matches = (selection as any).isAgentChatConfiguredPickerBinding
  assert.equal(typeof matches, "function")
  const inventory = { entries: [entry] }, rows = selection.listAgentChatConfiguredPickerRows(inventory as never)
  assert.equal(matches({ ...ref("first").choice, connectionId: "a".repeat(32) }, inventory, rows), true)
  assert.equal(matches(ref("first").choice, inventory, rows), true)
  assert.equal(matches({ ...ref("first").choice, connectionId: b }, inventory, rows), false)
  assert.equal(matches({ ...ref("first").choice, connectionId: "b".repeat(32) }, inventory, rows), false)
  assert.equal(matches({ ...ref("first").choice, connectionId: "a".repeat(32), harnessId: "claude-code" }, inventory, rows), false)
  assert.equal(matches({ ...ref("first").choice, connectionId: "a".repeat(32) }, { entries: [entry, { ...entry, connectionId: b }] }, rows), false)
})

test("3 fresh or empty unresolved new-chat hydration keeps the previous default instead of clearing it", async () => {
  const fs = await import("node:fs/promises"), ts = await import("typescript")
  const { registerRepositoryImportResolution } = await import("./_helpers/sessionTestHelpers.mts")
  registerRepositoryImportResolution()
  const storage = await import("../app/studio/_components/containers/studioComposerDraftStorage.ts")
  const { resolveCodevalancheStudioConversationModelFallback } = await import("../app/studio/_components/codevalancheStudioChatPanelModel.ts")
  const { classifyCodevalancheModelSelection } = await import("../lib/ai/codevalancheProviderContracts.ts")
  const { CodevalancheModelChoiceSchema } = await import("../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts")
  const source = await fs.readFile(new URL("../app/studio/_components/containers/useAgentChatDraftContinuity.ts", import.meta.url), "utf8")
  const tree = ts.createSourceFile("continuity.ts", source, ts.ScriptTarget.Latest, true)
  let effect = ""
  const visit = (node: import("typescript").Node) => { if (ts.isCallExpression(node) && node.expression.getText(tree) === "useEffect" && node.getText(tree).includes("const storedRunDraft")) effect = node.getText(tree); ts.forEachChild(node, visit) }
  visit(tree); assert.ok(effect)
  for (const stored of [null, { kind: "legacy_unresolved", draft: { body: "", references: [], attachments: [], attachmentBatchId: "batch", modelId: "codex:codevalanche-harness-default", modelChoice: { connectionId: "b".repeat(32), driverId: "codex", harnessId: "codex", modelId: "codevalanche-harness-default" } } }]) {
    const actions: any[] = [], writes: any[] = [], composerDraftRef = { current: null as any }
    const scope: Record<string, any> = { ...draftContinuityModelProvenanceScope(),
      useEffect: (body: () => void) => body(), isActiveConversationChatStateCurrent: true, takeLeavingComposerCarry: undefined, isDurableDraftAlreadySent, latestConversationRef: { current: null },
      input: { selectedWorkspace: { id: "workspace" }, conversationId: "draft-new", conversation: null, composerDraftStorageSubject: { tenantId: "tenant", userId: "user" } },
      chat: { selectedChatModelId: "codex:prior-default", chatModelOptions: [], pendingChatAttachments: [], attachmentBatchId: "batch" },
      activeConversationKey: "workspace:draft-new", modelAuthorityIdentity: "subject", composerDraftRef,
      locallyRestoredComposerModelRef: { current: false }, workspaceRevisionRef: { current: "revision" },
      terminalDefaultChatModelId: "codex:prior-default", dispatch: (action: any) => actions.push(action),
      buildCodevalancheWorkspaceRevisionToken: () => "revision", readStoredComposerRunDraftState: () => stored,
      isDraftWorkspaceConversationId: (id: string) => id === "draft-new", readStoredAppModelPreference: () => null,
      resolveCodevalancheStudioConversationModelFallback, buildStudioChatComposerDraft: storage.buildStudioChatComposerDraft,
      mergeRestoredComposerDraftAttachments: storage.mergeRestoredComposerDraftAttachments,
      buildStudioChatAttachmentBatchId: () => "batch", getComposerDraftWorkspaceRevision: (draft: any) => draft.workspaceRevision,
      readStudioComposerReferenceSpellings: (draft: any) => draft.references ?? [], setSelectedChatModelReasoning() {},
      writeStoredComposerRunDraftState: (...args: any[]) => writes.push(args.at(-1)),
      CodevalancheModelChoiceSchema, classifyCodevalancheModelSelection, CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID: "codevalanche-harness-default",
      isAgentChatRunChoiceAvailable: selection.isAgentChatRunChoiceAvailable,
    }
    new Function(...Object.keys(scope), await draftContinuityModelProvenanceSource() + "\n" + ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(scope))
    assert.deepEqual(actions.filter(action => action.type === "chat/setSelectedModelId"), [{ type: "chat/setSelectedModelId", modelId: "codex:prior-default" }])
    assert.equal(composerDraftRef.current.modelId, "codex:prior-default")
    assert.equal(writes.at(-1).modelId, "codex:prior-default")
  }
})


test("A7 new-chat terminal effect retains the prior native default while inventory arrives and depends on inventory", async () => {
  const fs = await import("node:fs/promises"), ts = await import("typescript")
  const source = await fs.readFile(new URL("../app/studio/_components/containers/useAgentChatDraftContinuity.ts", import.meta.url), "utf8")
  const tree = ts.createSourceFile("continuity.ts", source, ts.ScriptTarget.Latest, true)
  let effect = ""
  const visit = (node: import("typescript").Node) => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(tree) === "useEffect" && node.getText(tree).includes("const terminalOption")) effect = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree); assert.ok(effect)
  const dependencies: unknown[][] = [], actions: unknown[] = [], inventory = { entries: [] }
  const chat = { chatModelsStatus: "live", chatModelOptions: [{ id: "codex:prior-default", modelChoice: { connectionId: "a".repeat(32), driverId: "codex", harnessId: "codex", modelId: "prior-default" } }], chatConfiguredConnectionInventory: inventory }
  const scope = {
    useEffect: (body: () => void, deps: unknown[]) => { dependencies.push(deps); body() },
    isActiveConversationChatStateCurrent: true, chat, mayOpenOnDefaultModel: true,
    unresolvedAutomaticScope: { current: null }, activeConversationKey: "workspace:draft-new",
    locallyRestoredComposerModelRef: { current: false }, composerDraftRef: { current: null },
    terminalDefaultChatModelId: "codex:prior-default", resolveAgentChatConfiguredInitialSelection: () => null,
    selectCapturedChoice: () => assert.fail("no inventory choice exists"),
    dispatch: (action: unknown) => actions.push(action),
  }
  const run = new Function(...Object.keys(scope), ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)
  run(...Object.values(scope))
  assert.deepEqual(actions, [{ type: "chat/setSelectedModelId", modelId: "codex:prior-default" }])
  assert.ok(dependencies[0].includes(inventory))
})


test("A7 a blocked Automatic selection always supplies a Send refusal reason", async () => {
  const fs = await import("node:fs/promises"), ts = await import("typescript")
  const source = await fs.readFile(new URL("../app/studio/_components/CodevalancheStudioChatPanel.tsx", import.meta.url), "utf8")
  const tree = ts.createSourceFile("panel.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let statement = ""
  const visit = (node: import("typescript").Node) => {
    if (ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => ts.isObjectBindingPattern(declaration.name)
      && declaration.name.elements.some(element => ts.isIdentifier(element.name) && element.name.text === "composerModelReason"))) statement = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree); assert.ok(statement)
  assert.match(statement, /resolveCodevalancheStudioPanelComposerModelState\(input,\s*hasSelectedRunnableModel,\s*resolvedModelSelection\.reason\)/)
  const { registerRepositoryImportResolution } = await import("./_helpers/sessionTestHelpers.mts")
  registerRepositoryImportResolution()
  const { resolveCodevalancheStudioPanelModelReason, resolveCodevalancheStudioPanelComposerModelState } = await import("../app/studio/_components/codevalancheStudioComposerNoModelNotice.ts")
  assert.ok(resolveCodevalancheStudioPanelModelReason(false, null)?.message?.key)
  assert.equal(resolveCodevalancheStudioPanelModelReason(true, null), null)
  assert.ok(resolveCodevalancheStudioPanelComposerModelState({ selectedChatRunModelChoice: automatic, nativePermissionPolicyReady: false } as never, false, null).composerModelReason?.message.key)
})

async function loadContinuityEffect(marker: string) {
  const fs = await import("node:fs/promises"), ts = await import("typescript")
  const { registerRepositoryImportResolution } = await import("./_helpers/sessionTestHelpers.mts")
  registerRepositoryImportResolution()
  const source = await fs.readFile(new URL("../app/studio/_components/containers/useAgentChatDraftContinuity.ts", import.meta.url), "utf8")
  const tree = ts.createSourceFile("continuity.ts", source, ts.ScriptTarget.Latest, true)
  let effect = ""
  const visit = (node: import("typescript").Node) => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(tree) === "useEffect" && node.getText(tree).includes(marker)) effect = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree); assert.ok(effect, marker)
  const code = await draftContinuityModelProvenanceSource() + "\n" + ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return (scope: Record<string, unknown>) => {
    const full = { ...draftContinuityModelProvenanceScope(), ...scope }
    return new Function(...Object.keys(full), code)(...Object.values(full))
  }
}

async function openingHydrationScope(input: { conversation: unknown; stored: unknown; chat: Record<string, unknown> }) {
  const storage = await import("../app/studio/_components/containers/studioComposerDraftStorage.ts")
  const { resolveCodevalancheStudioConversationModelFallback } = await import("../app/studio/_components/codevalancheStudioChatPanelModel.ts")
  const { classifyCodevalancheModelSelection } = await import("../lib/ai/codevalancheProviderContracts.ts")
  const { CodevalancheModelChoiceSchema } = await import("../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts")
  const { buildStudioChatComposerRunDraft } = await import("../app/studio/_components/containers/studioComposerRunDraftModel.ts")
  const actions: any[] = [], locallyRestoredComposerModelRef = { current: false }, composerDraftRef = { current: null as any }
  const chat = { selectedChatModelId: "", chatModelOptions: [], pendingChatAttachments: [], attachmentBatchId: "batch", ...input.chat }
  const scope: Record<string, unknown> = {
    useEffect: (body: () => void) => body(), isActiveConversationChatStateCurrent: true, takeLeavingComposerCarry: undefined, isDurableDraftAlreadySent, latestConversationRef: { current: null },
    input: { selectedWorkspace: { id: "workspace" }, conversationId: "conversation", conversation: input.conversation, composerDraftStorageSubject: { tenantId: "tenant", userId: "user" } },
    chat, activeConversationKey: "workspace:conversation", modelAuthorityIdentity: "subject", composerDraftRef, locallyRestoredComposerModelRef,
    workspaceRevisionRef: { current: "revision" }, terminalDefaultChatModelId: "codex:prior-default", dispatch: (action: any) => actions.push(action),
    buildCodevalancheWorkspaceRevisionToken: () => "revision", readStoredComposerRunDraftState: () => input.stored,
    isDraftWorkspaceConversationId: (id: string) => id === "draft-new", readStoredAppModelPreference: () => null,
    resolveCodevalancheStudioConversationModelFallback, buildStudioChatComposerDraft: storage.buildStudioChatComposerDraft, buildStudioChatComposerRunDraft,
    mergeRestoredComposerDraftAttachments: storage.mergeRestoredComposerDraftAttachments,
    buildStudioChatAttachmentBatchId: () => "batch", getComposerDraftWorkspaceRevision: (draft: any) => draft.workspaceRevision,
    readStudioComposerReferenceSpellings: (draft: any) => draft.references ?? [], setSelectedChatModelReasoning() {},
    writeStoredComposerRunDraftState() {}, CodevalancheModelChoiceSchema, classifyCodevalancheModelSelection,
    CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID: "codevalanche-harness-default", isAgentChatRunChoiceAvailable: selection.isAgentChatRunChoiceAvailable,
    isAgentChatRestorableRunChoice: (selection as any).isAgentChatRestorableRunChoice, buildAgentChatRunChoiceSelection: selection.buildAgentChatRunChoiceSelection,
    isCodevalancheAgentDefaultRunChoice: (value: any) => value?.kind === "agent_default",
    selectCapturedChoice: (choice: any, modelId?: string) => actions.push({ type: "captured", choice, modelId }),
  }
  return { scope, actions, locallyRestoredComposerModelRef }
}

const priorOption = { id: "codex:prior-default", label: "Prior", provider: "codex", modelChoice: { connectionId: "a".repeat(32), driverId: "codex", harnessId: "codex", modelId: "prior-default" }, harnessAvailability: [{ harnessId: "codex", executable: true }] }
const staleChoice = { connectionId: "c".repeat(32), driverId: "codex", harnessId: "codex", modelId: "gone" }

test("3a an existing conversation with an EMPTY unresolved draft keeps a model and leaves the last rung free", async () => {
  const run = await loadContinuityEffect("const storedRunDraft = readStoredComposerRunDraftState")
  const stored = { kind: "legacy_unresolved", draft: { body: "", references: [], attachments: [], attachmentBatchId: "batch", modelId: "codex:codevalanche-harness-default",
    modelChoice: { connectionId: "b".repeat(32), driverId: "codex", harnessId: "codex", modelId: "codevalanche-harness-default" } } }
  const { scope, actions, locallyRestoredComposerModelRef } = await openingHydrationScope({ conversation: { modelId: null }, stored, chat: { chatModelOptions: [priorOption] } })
  run(scope)
  assert.equal(locallyRestoredComposerModelRef.current, false, "an empty unresolved draft must not block the last-rung default")
  assert.deepEqual(actions.filter(action => action.type === "chat/setSelectedModelId"), [{ type: "chat/setSelectedModelId", modelId: "codex:prior-default" }])
})

test("3b a stale or malformed saved conversation preference falls back to the terminal default instead of owning the composer", async () => {
  const run = await loadContinuityEffect("const storedRunDraft = readStoredComposerRunDraftState")
  const cases: Array<[unknown, Record<string, unknown>]> = [
    [{ modelId: "codex:gone", modelPreference: { modelChoice: staleChoice, reasoningEffort: null } }, { chatModelOptions: [priorOption], chatConfiguredConnectionInventory: { entries: [] } }],
    [{ modelId: null, modelPreference: { modelChoice: { kind: "agent_default", connectionId: "not-a-connection" }, reasoningEffort: null } }, {}],
  ]
  for (const [conversation, chat] of cases) {
    const { scope, actions, locallyRestoredComposerModelRef } = await openingHydrationScope({ conversation, stored: null, chat })
    run(scope)
    assert.equal(actions.some(action => action.type === "captured"), false, "an unavailable saved choice is never installed")
    assert.equal(locallyRestoredComposerModelRef.current, false, "a stale preference must not block the last rung")
    assert.equal(actions.filter(action => action.type === "chat/setSelectedModelId").at(-1)?.modelId, "codex:prior-default")
  }
  // A valid saved choice still owns the composer.
  const valid = { modelChoice: priorOption.modelChoice, reasoningEffort: null }
  const { scope, actions, locallyRestoredComposerModelRef } = await openingHydrationScope({ conversation: { modelId: "codex:prior-default", modelPreference: valid }, stored: null, chat: { chatModelOptions: [priorOption] } })
  run(scope)
  assert.deepEqual(actions.find(action => action.type === "captured")?.choice, priorOption.modelChoice)
  assert.equal(locallyRestoredComposerModelRef.current, true)
})

test("3c an unavailable canonical app preference never empties the composer; an available one still applies", async () => {
  const run = await loadContinuityEffect("const canonicalApp = appUiState?.lastModelChoicePreference")
  const { resolveStudioModelPreference } = await import("../lib/codevalanche/studio/studioUiStateDocument.ts")
  const cases: Array<[unknown, boolean]> = [[{ modelChoice: staleChoice, reasoningEffort: null }, false], [{ modelChoice: automatic, reasoningEffort: null }, true]]
  for (const [preference, expectApplied] of cases) {
    const actions: any[] = [], patches: any[] = []
    let settle!: () => void
    const done = new Promise<void>(resolve => { settle = resolve })
    const composerDraftRef = { current: { body: "", references: [], attachments: [], modelId: "codex:prior-default" } as any }
    run({
      useEffect: (body: () => void) => body(), isActiveConversationChatStateCurrent: true, takeLeavingComposerCarry: undefined, isDurableDraftAlreadySent, latestConversationRef: { current: null }, window: {},
      session: { authorized: true, session: { tenantId: "tenant", userId: "user" } },
      input: { selectedWorkspace: { id: "workspace" }, conversationId: "draft-new", composerDraftStorageSubject: { tenantId: "tenant", userId: "user" } },
      chat: { chatModelOptions: [priorOption], chatConfiguredConnectionInventory: { entries: [entry] } },
      beginCodevalancheSessionBoundRequest: () => 1, mayCodevalancheSessionBoundRequestPublish: () => true,
      activeConversationKey: "k", activeConversationKeyRef: { current: "k" }, modelAuthorityIdentity: "subject",
      captureComposerDraftHydrationState: () => ({ isContentCurrent: () => true, isModelCurrent: () => true }),
      locallyRestoredComposerModelRef: { current: false }, composerDraftRef, workspaceRevisionRef: { current: "r" },
      runAfterCodevalancheStudioBootAdmission: async (read: () => Promise<unknown>) => { try { return await read() } finally { setTimeout(settle, 0) } },
      fetchStudioAppUiState: async () => ({ lastModelChoicePreference: preference, lastModelPreference: null }),
      fetchStudioWorkspaceComposerDraft: async () => null,
      isDraftWorkspaceConversationId: (id: string) => id === "draft-new",
      resolveAgentChatConfiguredInitialSelection: selection.resolveAgentChatConfiguredInitialSelection,
      isAgentChatRestorableRunChoice: (selection as any).isAgentChatRestorableRunChoice,
      buildAgentChatRunChoiceSelection: selection.buildAgentChatRunChoiceSelection,
      patchActiveComposerDraft: (patch: any) => patches.push(patch), selectCapturedChoice: (choice: any) => actions.push(choice),
      setSelectedChatModelReasoning() {}, dispatch: (action: any) => actions.push(action),
      writeStoredAppModelPreference() {}, normalizeStoredWorkspaceModelPreference: () => null, resolveStudioModelPreference,
    })
    await done
    await new Promise(resolve => setTimeout(resolve, 0))
    if (expectApplied) assert.deepEqual(actions, [automatic])
    else {
      assert.deepEqual(actions, [], "the stale canonical choice is not installed")
      assert.deepEqual(patches, [])
      assert.equal(composerDraftRef.current.modelId, "codex:prior-default", "the previous default stays on the composer")
    }
  }
})
