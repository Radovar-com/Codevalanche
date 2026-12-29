import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import { build } from "esbuild"
import path from "node:path"
import test from "node:test"
import ts from "typescript"
import { hasComposerSecret } from "../../app/studio/_components/composerSecretText.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { sol02Receipt } from "../_helpers/sol02SteerRendererHarness.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
// Hands-free (sol/voce-hands-free stage 5): the handler asks the real rule whether voice may replace the box.
const { mayCodevalancheVoiceModeReplaceComposer } = await import("../../app/studio/_components/codevalancheVoiceModeComposerDraft.ts")
import { chromium } from "@playwright/test"
// The hooks' sentences come from the Studio bundle (live register #84): in the page, the shipped English words.
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB as ENGLISH_STUDIO_TRANSLATOR } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { ROUTE_CATALOG_SPECIFIERS, routeCatalogCommonJs } from "../helpers/routeCatalogModule.mts"

const root = path.resolve(import.meta.dirname, "../..")
const runtimeRequire = createRequire(import.meta.url)
const containerPath = "app/studio/_components/containers/useAgentChatDraftAttachments.ts"


// IO boundary only; the real L4 store engine/codec and A02 sender runtime run.
function actualSteerBoundary(bindings: any) {
  const records = new Map<string, any>()
  return createAgentChatSteerUiRuntime({
    storage: { async change(key, update) { const next=update(records.get(key)??null);records.set(key,structuredClone(next));return structuredClone(next) }, async read(key) { return records.get(key)??null }, async page() { return {records:[],next:null} } },
    fetchImpl: bindings.fetch,
    current: () => ({
      identity: {authorityKey:"fixture",tenantId:"tenant",userId:"user",workspaceId:"workspace",conversationId:"A",runId:null,turnId:null,harnessId:"codex",driverId:"codex",accountKey:"fixture",modelId:bindings.chat.selectedChatModelId},
      conversationKey:bindings.activeConversationKey, canUseRun:()=>true,
      captureContent:()=>({revision:"fixture",isContentCurrent:()=>true}),
      readComposer:()=>bindings.getConversationChatState(bindings.activeConversationKey),
      project:entry=>bindings.dispatchChatActionForConversation(bindings.activeConversationKey,{type:"chat/addLocalEntries",entries:[entry]}),
      changePrompt:prompt=>{bindings.dispatchChatActionForConversation(bindings.activeConversationKey,{type:"chat/setPrompt",prompt});bindings.patchStoredComposerDraft("A",{body:prompt,pendingAdmissionKey:undefined})},
      rememberPending(){},forgetPending(){},onUnknown(){},
    }),
  })
}
function canonicalSteerReply() {
  const receipt=sol02Receipt("run-A","steer-A","follow up A",{workspaceId:"workspace",conversationId:"A"})
  return {ok:true,runId:"run-A",messageId:"desktop-run-steer:run-A:steer-A",createdAt:receipt.native!.acceptedAt,receipt}
}

function compile(source: string) {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
}

test("a voice submission queued for the next frame cannot submit the destination conversation", async () => {
  const file = "app/studio/_components/CodevalancheStudioChatPanel.tsx"
  const source = await fs.readFile(path.join(root, file), "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "sendVoiceModeUtterance") handler = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(handler)
  const frames: Array<() => void> = []
  let submits = 0
  const form = { isConnected: true, requestSubmit: () => { submits++ } }
  const ownerRef = { current: { id: "workspace:A" } }
  const bindings = {
    input: { chatInputRef: { current: { value: "" } }, onChangeAgentPrompt: () => {}, onRunAgentLoop: async () => { submits++; return "accepted" } },
    composerFormRef: { current: form },
    voiceModeOwnerId: "workspace:A",
    voiceModeOwnerRef: ownerRef,
    voiceDraftRef: { current: null }, pendingFolderPath: null, sendToCoordinator: () => null, voiceFinishRef: { current: null }, buildFastModeSubmission: () => null, mayCodevalancheVoiceModeReplaceComposer,
    window: { requestAnimationFrame: (callback: () => void) => { frames.push(callback) } },
  }
  const send = new Function(...Object.keys(bindings), `${compile(handler)};return sendVoiceModeUtterance`)(...Object.values(bindings))
  const stale = send("say this in A")
  ownerRef.current = { id: "workspace:B" }
  frames.shift()!()
  assert.equal(await stale, "refused")
  assert.equal(submits, 0)
  ownerRef.current = { id: "workspace:A" }
  bindings.input.chatInputRef.current.value = ""
  const current = send("say this in A")
  frames.shift()!()
  assert.equal(await current, "accepted")
  assert.equal(submits, 1)
  bindings.input.chatInputRef.current.value = "Keep my typed draft"
  assert.equal(await send("another spoken utterance"), "busy")
  assert.equal(bindings.input.chatInputRef.current.value, "Keep my typed draft")
  assert.equal(submits, 1)
})

test("voice draft admission acknowledges only its exact workspace, source task and live owner", async () => {
  const file = "app/studio/_components/CodevalancheStudioChatPanel.tsx"
  const tree = ts.createSourceFile(file, await fs.readFile(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "sendVoiceModeUtterance") handler = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(handler)
  const ownerRef = { current: { id: "workspace:draft" } }
  const acknowledgements: unknown[] = []
  let options: { capturedAt: string; onConversationMaterialized: (handoff: unknown) => void } | undefined
  const bindings = {
    input: {
      selectedWorkspace: { id: "workspace" }, conversationId: "draft",
      chatInputRef: { current: { value: "" } }, onChangeAgentPrompt: () => {},
      onRunAgentLoop: async (_event: unknown, _submission: unknown, value: typeof options) => { options = value; return "accepted" },
    },
    composerFormRef: { current: { isConnected: true } },
    voiceModeOwnerId: "workspace:draft", voiceModeOwnerRef: ownerRef,
    voiceDraftRef: { current: null }, pendingFolderPath: null, sendToCoordinator: () => null, voiceFinishRef: { current: null }, buildFastModeSubmission: () => null, mayCodevalancheVoiceModeReplaceComposer,
    window: { requestAnimationFrame: (callback: () => void) => callback() },
  }
  const send = new Function(...Object.keys(bindings), `${compile(handler)};return sendVoiceModeUtterance`)(...Object.values(bindings))
  assert.equal(await send("Start my task", {
    capturedAt: "2026-09-07T13:20:00.000Z", sourceSessionId: "voice-session", submissionToken: "utterance-1",
    acknowledgeOwnAdmission: (handoff: unknown) => { acknowledgements.push(handoff); return true },
  }), "accepted")
  assert.equal(options?.capturedAt, "2026-09-07T13:20:00.000Z")
  assert.ok(options)
  options.onConversationMaterialized({ workspaceId: "other-workspace", fromConversationId: "draft", toConversationId: "persisted" })
  options.onConversationMaterialized({ workspaceId: "workspace", fromConversationId: "other-draft", toConversationId: "persisted" })
  assert.deepEqual(acknowledgements, [])
  options.onConversationMaterialized({ workspaceId: "workspace", fromConversationId: "draft", toConversationId: "persisted" })
  assert.deepEqual(acknowledgements, [{ sourceSessionId: "voice-session", submissionToken: "utterance-1", fromOwnerId: "workspace:draft", toOwnerId: "workspace:persisted" }])
  ownerRef.current = { id: "workspace:task-B" }
  options.onConversationMaterialized({ workspaceId: "workspace", fromConversationId: "draft", toConversationId: "persisted" })
  assert.equal(acknowledgements.length, 1, "a late materialization cannot reclaim Voice mode after switching to B")
})

test("browser URL preference refuses a conflicting save without a false local toggle", async () => {
  const { formatCodevalancheStudioBrowserFailure } = await import("../../app/studio/_components/codevalancheStudioBrowserFailureMessage.ts")
  const file = "app/studio/_components/CodevalancheStudioBrowserPanel.tsx"
  const tree = ts.createSourceFile(file, await fs.readFile(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleToggleFullUrl") handler = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(handler)
  const settings = { browser: { showFullUrl: false } }
  const writes: unknown[] = [], notices: string[] = [], events: unknown[] = []
  const bindings = {
    formatCodevalancheStudioBrowserFailure,
    browserSettings: settings.browser,
    setBrowserSettings: (value: unknown) => writes.push(value), setBrowserNotice: (value: string) => notices.push(value),
    fetchCodevalancheDesktopSettings: async () => ({ ok: true, settings, revision: "current" }),
    saveCodevalancheDesktopSettings: async (_settings: unknown, _fetch: unknown, options: { expectedRevision: string }) => {
      assert.equal(options.expectedRevision, "current")
      return { ok: false, settings, error: "settings_revision_conflict" }
    },
    normalizeCodevalancheDesktopBrowserSettings: (value: unknown) => value,
    window: { dispatchEvent: (event: unknown) => events.push(event) },
  }
  const toggle = new Function(...Object.keys(bindings), `${compile(handler)};return handleToggleFullUrl`)(...Object.values(bindings))
  await toggle()
  assert.deepEqual(writes, [])
  assert.deepEqual(events, [])
  assert.equal(notices.length, 1)
  assert.match(notices[0]!, /\[CV-PREVIEW-010\]$/)
  assert.doesNotMatch(notices[0]!, /settings_revision_conflict/)
})

async function readContainerCode() {
  const source = (await Promise.all([containerPath, "app/studio/_components/containers/useAgentChatDelivery.ts"].map(file =>
    fs.readFile(path.join(root, file), "utf8")))).join("\n")
  const tree = ts.createSourceFile(containerPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let steer = ""
  let attachments = ""
  let recoverRejectedText = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "steerRunningAgent") steer = node.getText(tree)
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleRecoverRejectedComposerText") recoverRejectedText = node.getText(tree)
    if (ts.isCallExpression(node) && node.expression.getText(tree) === "useStudioChatAttachments") {
      attachments = node.arguments[0]!.getText(tree)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(steer && attachments, "exercise the container's actual steer handler and attachment wiring")
  return { steer, attachments, recoverRejectedText }
}

test("late failed large-paste recovery restores A without reading, changing or focusing B", async () => {
  const file = "app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts"
  const source = await fs.readFile(path.join(root, file), "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "ingestComposerLargeText") handler = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  let reject!: () => void
  let active = "A"
  const prompts = { A:"draft A", B:"draft B" }
  const textarea = { current:{value:prompts.A} }
  const ownerRef = {current:{id:"workspace:A"}}
  let focuses = 0
  const recover = (current: string, text: string) => `${current}\n\n${text}`
  const { recoverRejectedText } = await readContainerCode()
  assert.ok(recoverRejectedText)
  const storedWrites: string[] = []
  const recoveryBindings = {
    input:{conversationId:"A"}, activeConversationKey:"workspace:A",
    getConversationChatState:(key:string)=>({agentPrompt:prompts[key.split(":")[1]]}),
    buildStudioLargePasteRecoveryPrompt:recover,
    dispatchChatActionForConversation:(key:string,action:{prompt:string})=>{prompts[key.split(":")[1]]=action.prompt},
    patchStoredComposerDraft:(id:string)=>{storedWrites.push(id)},
    noteNewTaskBoxEdit:(body:string)=>{assert.equal(body,"draft A\n\nfull pasted text")},
  }
  const scopedRecovery = new Function(...Object.keys(recoveryBindings),`${compile(recoverRejectedText)};return handleRecoverRejectedComposerText`)(...Object.values(recoveryBindings))
  const bindings = {
    input:{
      agentPrompt:prompts.A, isRunningAgent:false, chatInputRef:textarea,
      onChangeAgentPrompt:(body:string)=>{prompts[active] = body},
      onAddAttachmentFiles:(_files:File[],options:{onRejected:()=>void})=>{reject=options.onRejected},
      onRecoverRejectedComposerText:scopedRecovery,
    },
    hasComposerSecret,
    composerOwnerRef:ownerRef,
    voiceModeOwnerRef:ownerRef,
    buildStudioLargePasteFileIdentity:()=>({fileName:"paste.txt",mimeType:"text/plain"}),
    buildStudioComposerPasteHandle:()=>"paste-handle",
    decideStudioComposerPaste:({text}:{text:string})=>({kind:"collapsed-card",fullText:text,card:{fileName:"paste.txt"}}),
    buildStudioLargePasteRecoveryPrompt:recover,
    focusComposerAt:()=>{focuses++},
  }
  const ingest = new Function(...Object.keys(bindings), `${compile(handler)};return ingestComposerLargeText`)(...Object.values(bindings))
  assert.equal(ingest("full pasted text",()=>{}),true)
  active="B"
  textarea.current.value=prompts.B
  ownerRef.current={id:"workspace:B"}
  reject()
  assert.equal(prompts.A,"draft A\n\nfull pasted text")
  assert.equal(prompts.B,"draft B")
  assert.equal(focuses,0)
  assert.deepEqual(storedWrites,["A"])
})

test("a delayed steer acknowledgement clears only A and preserves B's newer draft", async () => {
  const { steer } = await readContainerCode()
  let active = "workspace:A"
  const chats = new Map([ [active, { agentPrompt: "follow up A" }], ["workspace:B", { agentPrompt: "unsent B" }] ])
  const writes: string[] = []
  let complete!: (response: Response) => void
  const delayed = new Promise<Response>((resolve) => { complete = resolve })
  const bindings = {
    followUpCapability: { effectiveBehavior: "steer" },
    input: { selectedWorkspace: { id: "workspace" }, conversationId: "A" },
    chat: { selectedChatModelId: "model:A" },
    activeConversationKey: "workspace:A",
    activeConversationKeyRef: { get current() { return active } },
    classifyCodevalancheComposerSteerDelivery: () => "delivered",
    getConversationChatState: (key: string) => chats.get(key),
    dispatchChatActionForConversation: (key: string, action: { type: string; prompt?: string }) => {
      if (action.type === "chat/setPrompt") chats.get(key)!.agentPrompt = action.prompt!
    },
    appendStoredStudioChatLocalEntries: () => {},
    dispatch: (action: { prompt: string }) => { chats.get(active)!.agentPrompt = action.prompt },
    patchActiveComposerDraft: () => { writes.push("A") },
    patchStoredComposerDraft: (id: string) => { writes.push(id) },
    fetch: () => delayed,
  }
  const ports = {
    ...bindings,
    steerReceipts: { isCurrent: () => bindings.activeConversationKeyRef.current === bindings.activeConversationKey },
    steerOutbox: actualSteerBoundary(bindings),
  }
  const run = new Function(...Object.keys(ports), `${compile(steer)}; return steerRunningAgent`)(...Object.values(ports))
  const pending = run({ runId: "run-A", messageId: "steer-A", message: "follow up A" })
  active = "workspace:B"
  complete(new Response(JSON.stringify(canonicalSteerReply()), { status: 200 }))
  assert.equal(await pending, "delivered")
  assert.equal(chats.get("workspace:B")!.agentPrompt, "unsent B")
  assert.equal(chats.get("workspace:A")!.agentPrompt, "")
  assert.deepEqual(writes, ["A"])
})

test("a delayed steer acknowledgement preserves text written after the submitted follow-up", async () => {
  const { steer } = await readContainerCode()
  let prompt = "follow up A"
  let complete!: (response: Response) => void
  const delayed = new Promise<Response>((resolve) => { complete = resolve })
  let clears = 0
  const bindings = {
    followUpCapability: { effectiveBehavior: "steer" },
    input: { selectedWorkspace: { id: "workspace" }, conversationId: "A" },
    chat: { selectedChatModelId: "model:A" },
    activeConversationKey: "workspace:A",
    activeConversationKeyRef: { current: "workspace:A" },
    classifyCodevalancheComposerSteerDelivery: () => "delivered",
    getConversationChatState: () => ({ agentPrompt: prompt }),
    dispatchChatActionForConversation: (_key: string, action: { type: string; prompt?: string }) => {
      if (action.type === "chat/setPrompt") prompt = action.prompt!
    },
    appendStoredStudioChatLocalEntries: () => {},
    dispatch: (action: { prompt: string }) => { prompt = action.prompt },
    patchActiveComposerDraft: () => { clears++ },
    patchStoredComposerDraft: () => { clears++ },
    fetch: () => delayed,
  }
  const ports = {
    ...bindings,
    steerReceipts: { isCurrent: () => bindings.activeConversationKeyRef.current === bindings.activeConversationKey },
    steerOutbox: actualSteerBoundary(bindings),
  }
  const run = new Function(...Object.keys(ports), `${compile(steer)}; return steerRunningAgent`)(...Object.values(ports))
  const pending = run({ runId: "run-A", messageId: "steer-A", message: prompt })
  prompt = "next message A"
  complete(new Response(JSON.stringify(canonicalSteerReply()), { status: 200 }))
  assert.equal(await pending, "delivered")
  assert.equal(prompt, "next message A")
  assert.equal(clears, 0)
})

// Resolve the real readers and their relative imports before inserting them
// into the page's closed CommonJS registry. The hooks still own the test fetch.
async function browserModule(file: string) {
  const result = await build({
    entryPoints: [path.join(root, file)],
    alias: { zod: runtimeRequire.resolve("zod") },
    platform: "browser", format: "cjs", bundle: true, write: false,
  })
  return result.outputFiles[0]!.text
}

async function addConversationTypes(modules: Record<string, string>) {
  const file = "lib/codevalanche/workspace/workspaceConversationTypes.ts"
  modules[`../../../../${file}`] = compile(await fs.readFile(path.join(root, file), "utf8"))
}

for (const switchDuring of ["upload", "preparation", "rejected-upload"] as const) {
test(`mounted attachment ${switchDuring} completes in A after switching to B without corrupting either stored draft`, async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  // The composer draft hook mints content intents with crypto.randomUUID, which a browser
  // exposes only in a secure context: serve the probe from loopback like the desktop shell.
  await page.route("http://127.0.0.1/attachment-isolation", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/attachment-isolation")
  const { attachments } = await readContainerCode()
  const modules: Record<string, string> = {}
  for (const [id, file] of Object.entries({ react: "react.development.js", "react-dom": "react-dom.development.js", "react-dom/client": "react-dom-client.development.js", scheduler: "scheduler.development.js" })) {
    const packageName = id === "react-dom/client" ? "react-dom" : id
    modules[id] = await fs.readFile(path.join(path.dirname(runtimeRequire.resolve(`${packageName}/package.json`)), "cjs", file), "utf8")
  }
  modules.attachments = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/useStudioChatAttachments.ts"), "utf8"))
  modules["../../../../lib/agent/codevalancheWorkspaceAttachments.ts"] = await browserModule("lib/agent/codevalancheWorkspaceAttachments.ts")
  modules.composer = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/useStudioComposerDraft.ts"), "utf8"))
  await addConversationTypes(modules)
  modules["./studioComposerDraftContinuityActions.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/studioComposerDraftContinuityActions.ts"), "utf8"))
  modules["./studioComposerContentIntent.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/studioComposerContentIntent.ts"), "utf8"))
  modules["./studioChatAttachmentModel.ts"] = `
    exports.STUDIO_CHAT_ATTACHMENT_MAX_COUNT = 10;
    exports.STUDIO_CHAT_IMAGE_MIME_TYPES = new Set();
    exports.isOversizedNonImageStudioChatAttachment = () => false;
    exports.resolveStudioChatAttachmentMimeType = () => 'text/plain';
    exports.resolveStudioChatAttachmentCapabilityNotice = () => null;
    exports.buildStudioChatAttachmentBatchId = () => 'generated-batch';
    exports.prepareStudioChatAttachment = async (file) => {
      if (${JSON.stringify(switchDuring)} === 'preparation') await new Promise(resolve => { globalThis.finishPreparation = resolve; });
      return { fileName: file.name, mimeType: 'text/plain', sizeBytes: 3, kind: 'document', contentBase64: 'YWJj', previewUrl: null, previewText: 'abc' };
    };
  `
  modules["./studioChatAttachmentRejection.ts"] = `exports.resolveStudioChatAttachmentRejectionMessage = () => null; exports.localizeStudioChatAttachmentError = (message) => message;`
  modules["./studioContainerErrors.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/studioContainerErrors.ts"), "utf8"))
  modules["../../../../lib/localization/codevalancheStudioLocalization.ts"] = ENGLISH_STUDIO_TRANSLATOR
  // 28 Nov 2026 (Ș3): the screen asks through the door with a time limit; here it passes straight to this test's fetch.
  modules["../../../../lib/client-runtime/codevalancheRouteRequest.ts"] = "exports.CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000;exports.codevalancheRouteFetchWithin=()=>(url,init)=>fetch(url,init);exports.requestCodevalancheRoute=(url,init)=>fetch(url,init);"
  modules["../../../lib/client-runtime/codevalancheRouteRequest.ts"] = "exports.CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000;exports.codevalancheRouteFetchWithin=()=>(url,init)=>fetch(url,init);exports.requestCodevalancheRoute=(url,init)=>fetch(url,init);"
  modules["./studioComposerDraftStorage.ts"] = `
    exports.buildStudioChatComposerDraft = (draft) => ({ id:'draft', createdAt:'now', ...draft });
    exports.patchStudioChatComposerDraft = ({draft, patch}) => ({...draft, ...patch});
    exports.normalizeWorkspaceRevisionToken = (revision) => revision;
    exports.readStoredComposerDraftState = (_subject, _workspace, id) => structuredClone(globalThis.stored[id] ?? null);
    exports.writeStoredComposerDraftState = (_subject, _workspace, id, draft) => { globalThis.stored[id] = structuredClone(draft); };
    // Connections: the hook reads and writes through the run-draft door, which answers a resolved record.
    exports.readStoredComposerRunDraftState = (_subject, _workspace, id) => globalThis.stored[id] ? { kind: 'resolved', draft: structuredClone(globalThis.stored[id]) } : null;
    exports.writeStoredComposerRunDraftState = exports.writeStoredComposerDraftState;
  `
  // Neither conversation here selects a configured connection's Automatic row, so every draft is an
  // explicit-model draft and the run-draft model is the plain draft model.
  modules["./studioComposerRunDraftModel.ts"] = `
    const storage = require('./studioComposerDraftStorage.ts');
    exports.buildStudioChatComposerRunDraft = (draft) => storage.buildStudioChatComposerDraft(draft);
    exports.patchStudioChatComposerRunDraft = (input) => storage.patchStudioChatComposerDraft(input);
  `
  modules["../../../../lib/agent/codevalancheAgentRunSelection.ts"] = `exports.isCodevalancheAgentDefaultRunChoice = () => false;`
  modules["./studioDurableUiStateClient.ts"] = `exports.toStudioUiComposerDraft = (draft) => draft; exports.saveStudioWorkspaceComposerDraft = () => {};`
  modules["@/lib/codevalanche/workspace/workspaceRevision.ts"] = `exports.buildCodevalancheWorkspaceRevisionToken = () => 'revision';`
  modules.entry = compile(`
    const React = require('react');
    const { createRoot } = require('react-dom/client');
    const { useStudioComposerDraft } = require('composer');
    const { useStudioChatAttachments } = require('attachments');
    globalThis.stored = {};
    globalThis.observedDrafts = [];
    globalThis.errors = [];
    let settleUpload;
    globalThis.fetch = () => new Promise(resolve => { settleUpload = resolve; });
    const chats = { A: { agentPrompt: 'draft A', isRunningAgent: false, selectedChatModelId:'model-A', pendingChatAttachments:[], attachmentBatchId:'batch-A' }, B: { agentPrompt:'draft B', isRunningAgent: false, selectedChatModelId:'model-B', pendingChatAttachments:[], attachmentBatchId:'batch-B' } };
    let activeId = 'A';
    function Probe() {
      const [id, setId] = React.useState('A');
      const [, rerender] = React.useReducer(x => x + 1, 0);
      activeId = id;
      const chat = chats[id];
      // The container's selected model row (a local model may say it sees images).
      const selectedChatModel = null;
      const activeConversationKey = 'workspace:' + id;
      const activeConversationKeyRef = {get current(){return 'workspace:' + activeId;}};
      const input = { selectedWorkspace:{id:'workspace', rootDir:'/workspace'}, conversationId:id, setError:(message)=>{globalThis.errors.push(message);} };
      const composer = useStudioComposerDraft({ storageSubject:{tenantId:'tenant',userId:'user'}, workspaceId:'workspace', conversationId:id, selectedWorkspace:input.selectedWorkspace, workspaceRevisionRef:{current:'revision'}, getDraftInputs:()=>({body:chat.agentPrompt, attachments:chat.pendingChatAttachments, attachmentBatchId:chat.attachmentBatchId, modelId:chat.selectedChatModelId, reasoningEffort:null, mode:'chat'}) });
      globalThis.observedDrafts.push({id, body:composer.composerDraftRef.current?.body ?? null});
      React.useEffect(() => {
        composer.composerDraftRef.current = stored[id] ?? null;
        if (!stored[id]) composer.patchActiveComposerDraft({body:chat.agentPrompt});
      }, [id]);
      function apply(conversationId, action) {
        const target = chats[conversationId];
        if(action.type === 'chat/addPendingAttachment') target.pendingChatAttachments = [...target.pendingChatAttachments, action.attachment];
        if(action.type === 'chat/updatePendingAttachment') target.pendingChatAttachments = target.pendingChatAttachments.map(a => a.localId === action.localId ? {...a,...action.patch} : a);
        rerender();
      }
      const dispatch = action => apply(activeId, action);
      const dispatchChatActionForConversation = (key, action) => apply(key.split(':')[1], action);
      const updateActiveComposerDraftAttachments = composer.updateActiveComposerDraftAttachments;
      // The container's reader of the message's own files (8 Oct 2026). Both
      // conversations here are idle, where it is every pending file.
      const readComposerFollowUpAttachments = () => chat.pendingChatAttachments;
      // Neither conversation is a New task: there is no next message's box to note.
      const noteNewTaskBoxEdit = () => {};
      const hook = useStudioChatAttachments(${attachments});
      globalThis.harness = {
        switchToB: () => setId('B'),
        upload: () => { void hook.handleAddChatAttachmentFiles([new File(['abc'],'a.txt',{type:'text/plain'})]).finally(() => { globalThis.uploadFinished = true; }); },
        finish: () => settleUpload(${JSON.stringify(switchDuring)} === 'rejected-upload'
          ? new Response(JSON.stringify({error:'A upload refused'}),{status:400})
          : new Response(JSON.stringify({attachment:{id:'server-A',batchId:'batch-A',fileName:'a.txt',mimeType:'text/plain',sizeBytes:3,kind:'document'}}),{status:200})),
        read: () => ({chats,stored,activeDraft:composer.composerDraftRef.current,id,feedback:hook.attachmentFeedback,errors:globalThis.errors}),
      };
      return React.createElement('div', {'data-conversation':id}, chat.agentPrompt + ':' + chat.pendingChatAttachments.map(a => a.status).join(','));
    }
    createRoot(document.getElementById('root')).render(React.createElement(Probe));
  `)
  // P07: the composer builds its addresses from the generated route catalog.
  for (const id of ROUTE_CATALOG_SPECIFIERS) modules[id] ??= routeCatalogCommonJs()
  const factories = Object.entries(modules).map(([id, source]) => `${JSON.stringify(id)}:function(module,exports,require,process){\n${source}\n}`).join(",")
  const startupError = new Promise<never>((_resolve, reject) => page.once("pageerror", reject))
  await Promise.race([
    startupError,
    (async () => {
      await page.addScriptTag({ content: `(function(){const factories={${factories}},cache={};function require(id){if(cache[id])return cache[id].exports;if(!factories[id])throw Error('missing '+id);const module={exports:{}};cache[id]=module;factories[id](module,module.exports,require,{env:{NODE_ENV:'development'}});return module.exports;}require('entry');})();` })
      await page.waitForSelector('[data-conversation="A"]')
    })(),
  ])
  await page.evaluate(() => globalThis.harness.upload())
  if (switchDuring !== "preparation") {
    await page.waitForFunction(() => globalThis.harness.read().chats.A.pendingChatAttachments[0]?.status === "uploading")
  }
  await page.evaluate(() => globalThis.harness.switchToB())
  await page.waitForSelector('[data-conversation="B"]')
  if (switchDuring === "preparation") {
    await page.evaluate(() => globalThis.finishPreparation())
    await page.waitForFunction(() => globalThis.harness.read().chats.A.pendingChatAttachments[0]?.status === "uploading")
  }
  await page.evaluate(() => globalThis.harness.finish())
  await page.waitForFunction(() => globalThis.uploadFinished === true)
  const result = await page.evaluate(() => globalThis.harness.read())
  const expectedStatus = switchDuring === "rejected-upload" ? "error" : "ready"
  assert.equal(result.chats.A.pendingChatAttachments[0].status, expectedStatus, "A must not be left with an uploading chip")
  assert.equal(result.chats.B.pendingChatAttachments.length, 0)
  assert.equal(result.stored.A.body, "draft A")
  assert.equal(result.stored.A.attachments[0].status, expectedStatus)
  if (switchDuring !== "rejected-upload") assert.equal(result.stored.A.attachments[0].id, "server-A")
  assert.deepEqual(result.errors, [], "A's late failure must not set B's global error")
  assert.equal(result.feedback, null)
  assert.equal(result.stored.B.body, "draft B")
  assert.equal(result.stored.B.attachments.length, 0)
  assert.equal(result.activeDraft.body, "draft B", "the shared draft ref must still belong to B")
  const firstB = await page.evaluate(() => globalThis.observedDrafts.find((draft) => draft.id === "B"))
  assert.notEqual(firstB.body, "draft A", "a render before restoration effects cannot expose A's draft through B's ref")
})
}

/**
 * REVIEW FINDING 3 — THE REST OF A THREAD, MOUNTED.
 *
 * "After the first 120 entries the whole history is requested immediately; a
 * failure of that load is ignored."
 *
 * Both halves were in the code. `requestConversationSlice` followed its bounded
 * first page with `limit: page.total` — the entire thread in ONE request, issued
 * milliseconds after the page whose purpose is to avoid that read — and the
 * history completion asked for up to ten thousand entries in one go; both handled
 * failure with an empty `() => {}`, so a thread that lost its history said
 * nothing and simply looked short.
 *
 * This drives the real `useStudioConversationHistory` against a recording fetch:
 * the reviewer's three scenarios, and the pagination itself — every request is
 * one bounded `limit`/`before` page, never the whole thread.
 */
const afterHistoryWork = (page: import('@playwright/test').Page) => page.evaluate(() => (window as any).__afterHistoryWork())

async function openConversationHistoryProbe(t: import("node:test").TestContext) {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu", "--disable-gpu-shader-disk-cache"] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  t.after(() => assert.deepEqual(pageErrors, []))
  await page.setContent('<div id="root"></div>')
  const modules: Record<string, string> = {}
  for (const [id, file] of Object.entries({ react: "react.development.js", "react-dom": "react-dom.development.js", "react-dom/client": "react-dom-client.development.js", scheduler: "scheduler.development.js" })) {
    const packageName = id === "react-dom/client" ? "react-dom" : id
    modules[id] = await fs.readFile(path.join(path.dirname(runtimeRequire.resolve(`${packageName}/package.json`)), "cjs", file), "utf8")
  }
  // Real and unmodified: the loader, and the resource contract it reads.
  modules["../../../../lib/generated/contracts/workspace-routes/conversation-report.ts"] = await browserModule("lib/generated/contracts/workspace-routes/conversation-report.ts")
  modules["../../generated/contracts/workspace-routes/conversation-report.ts"] = modules["../../../../lib/generated/contracts/workspace-routes/conversation-report.ts"]!
  modules.history = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/useStudioConversationHistory.ts"), "utf8"))
  modules["./studioConversationResource.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/studioConversationResource.ts"), "utf8"))
  const workspaceRoutes = "lib/generated/contracts/workspace-routes/index.ts"
  modules[`../../../../${workspaceRoutes}`] = compile(await fs.readFile(path.join(root, workspaceRoutes), "utf8"))
  modules["./studioContainerErrors.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/studioContainerErrors.ts"), "utf8"))
  modules["../../../../lib/localization/codevalancheStudioLocalization.ts"] = ENGLISH_STUDIO_TRANSLATOR
  // 28 Nov 2026 (Ș3): the screen asks through the door with a time limit; here it passes straight to this test's fetch.
  modules["../../../../lib/client-runtime/codevalancheRouteRequest.ts"] = "exports.CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000;exports.codevalancheRouteFetchWithin=()=>(url,init)=>fetch(url,init);exports.requestCodevalancheRoute=(url,init)=>fetch(url,init);"
  modules["../../../lib/client-runtime/codevalancheRouteRequest.ts"] = "exports.CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000;exports.codevalancheRouteFetchWithin=()=>(url,init)=>fetch(url,init);exports.requestCodevalancheRoute=(url,init)=>fetch(url,init);"
  await addConversationTypes(modules)
  // The history loader uses the Studio recovery rule to classify a deleted conversation.
  modules["../../../../lib/isRecord.ts"] = compile(await fs.readFile(path.join(root, "lib/isRecord.ts"), "utf8"))
  modules["../boot/codevalancheStudioReadRecovery.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/boot/codevalancheStudioReadRecovery.ts"), "utf8"))
  modules["../../../../lib/desktop/codevalancheDesktopBootRequestTiming.ts"] = compile(await fs.readFile(path.join(root, "lib/desktop/codevalancheDesktopBootRequestTiming.ts"), "utf8"))
  modules["./codevalancheDesktopBootRequestsInFlight.ts"] = compile(await fs.readFile(path.join(root, "lib/desktop/codevalancheDesktopBootRequestsInFlight.ts"), "utf8"))
  // Real, unmodified sources: lane P1 moved the page-interval arithmetic and the
  // revision join into `lib` so the SERVER cuts the same page the client asks
  // for. The probe compiles them rather than stubbing them, because the page
  // plan this test asserts on is exactly what they compute. The entry bound shares the generated report limit.
  for (const leaf of ["workspaceConversationEntryBound", "workspaceConversationRevision"]) {
    modules[`../../../../lib/codevalanche/workspace/${leaf}.ts`] =
      compile(await fs.readFile(path.join(root, `lib/codevalanche/workspace/${leaf}.ts`), "utf8"))
  }
  await page.clock.install()
  modules.entry = compile(await fs.readFile(path.join(root, "tests/fixtures/studioConversationHistoryProbe.js"), "utf8")) + `
    const { unstable_IdlePriority, unstable_scheduleCallback } = require('scheduler');
    globalThis.__afterHistoryWork = () => new Promise(resolve => unstable_scheduleCallback(unstable_IdlePriority, resolve));
  `
  // P07: the composer builds its addresses from the generated route catalog.
  for (const id of ROUTE_CATALOG_SPECIFIERS) modules[id] ??= routeCatalogCommonJs()
  const factories = Object.entries(modules).map(([id, source]) => `${JSON.stringify(id)}:function(module,exports,require,process){\n${source}\n}`).join(",")
  await page.addScriptTag({ content: `(function(){const factories={${factories}},cache={};function require(id){if(cache[id])return cache[id].exports;if(!factories[id])throw Error('missing '+id);const module={exports:{}};cache[id]=module;factories[id](module,module.exports,require,{env:{NODE_ENV:'development'}});return module.exports;}require('entry');})();` })
  return page
}

/**
 * HISTORY ON DEMAND (owner decision, 9 Oct 2026). The two tests below replace
 * "a follow-up page that fails is a visible incomplete state, and the retry
 * completes the thread one page at a time" and the previous body of "a page in
 * flight is abandoned when the conversation changes, and cannot publish into the
 * new thread": both mounted the loader and expected it to walk the thread to its
 * oldest entry on its own, which is the behaviour the owner retired. Nothing is
 * read now until the reader climbs (`requestOlder`, what the scroll owner calls),
 * and each climb reads exactly one page.
 */
test("a page the reader asked for that fails is a visible incomplete state; the retry reads that page, and each further climb exactly one more", async (t) => {
  const page = await openConversationHistoryProbe(t)
  // The first page is already on screen (the studio document, or the slice a
  // client-side switch read). Opening it reads nothing more.
  await page.evaluate(() => globalThis.mountConversationHistoryProbe({ failAll: true }))
  await page.waitForSelector('[data-status="partial"]', { state: "attached" })
  await page.clock.runFor(200)
  await afterHistoryWork(page)
  assert.deepEqual((await page.evaluate(() => globalThis.conversationHistoryHarness.read())).requests, [], "opening reads nothing older")

  // The reader climbs; THAT page is what fails.
  await page.evaluate(() => globalThis.conversationHistoryHarness.requestOlder())
  await page.waitForSelector('[data-status="incomplete"]', { state: "attached" })
  const failedState = await page.evaluate(() => globalThis.conversationHistoryHarness.read())
  // NO STALE MERGE, NO CRASH, AND THE READER IS TOLD.
  assert.deepEqual(failedState.entries, ["a4", "a5"], "a failed page must not change the thread on screen")
  assert.equal(failedState.olderRemaining, 4, "the reader is told how much history is missing")
  assert.deepEqual(failedState.pages, [], "nothing was published")

  // The manual affordance behind the transcript's control reads THAT page, and stops.
  await page.evaluate(() => { globalThis.conversationHistoryHarness.failAll(false); globalThis.conversationHistoryHarness.retry() })
  await page.waitForFunction(() => globalThis.conversationHistoryHarness.read().entries.length === 4)
  await page.clock.runFor(200)
  await afterHistoryWork(page)
  const retried = await page.evaluate(() => globalThis.conversationHistoryHarness.read())
  assert.deepEqual(retried.entries, ["a2", "a3", "a4", "a5"])
  assert.equal(retried.status, "partial", "one page, not the rest of the thread")
  assert.equal(retried.olderRemaining, 2)
  const afterRetry = retried.requests.length

  // The next climb is the next page, and the thread is whole.
  await page.evaluate(() => globalThis.conversationHistoryHarness.requestOlder())
  await page.waitForSelector('[data-status="complete"]', { state: "attached" })
  const complete = await page.evaluate(() => globalThis.conversationHistoryHarness.read())
  assert.deepEqual(complete.entries, ["a0", "a1", "a2", "a3", "a4", "a5"])
  assert.equal(complete.olderRemaining, 0)
  assert.equal(complete.requests.length, afterRetry + 1, "exactly one read for the climb")
  // REAL PAGINATION: one bounded page per request, counted from the newest end,
  // never `limit: total` — which is exactly what the old follow-up asked for.
  for (const request of complete.requests) {
    assert.equal(request.limit, 2, JSON.stringify(request))
    assert.equal(request.conversationId, "cwc_a")
  }
  assert.ok(
    complete.requests.filter((request: { before: number }) => request.before === 2).length >= 2,
    "the retry re-asked for the page that failed, from the same offset",
  )
  assert.deepEqual(complete.requests.at(-1), { conversationId: "cwc_a", limit: 2, before: 4 })
  // A climb on a whole thread asks nothing, and nothing is asked past the end.
  await page.evaluate(() => globalThis.conversationHistoryHarness.requestOlder())
  await afterHistoryWork(page)
  assert.equal((await page.evaluate(() => globalThis.conversationHistoryHarness.read())).requests.length, complete.requests.length)
})

test("a page in flight is abandoned when the conversation changes, and cannot publish into the new thread", async (t) => {
  const page = await openConversationHistoryProbe(t)
  await page.evaluate(() => globalThis.mountConversationHistoryProbe({ gated: true }))
  await page.waitForSelector('[data-status="partial"]', { state: "attached" })
  await page.evaluate(() => globalThis.conversationHistoryHarness.requestOlder())
  await page.waitForFunction(() => globalThis.conversationHistoryHarness.read().requests.length === 1)
  // Mid-page, the reader opens another conversation.
  await page.evaluate(() => globalThis.conversationHistoryHarness.switchTo("cwc_b"))
  await page.waitForSelector('[data-conversation="cwc_b"]', { state: "attached" })
  await page.evaluate(() => { globalThis.conversationHistoryHarness.gate(false); globalThis.conversationHistoryHarness.releaseAll() })
  await page.clock.runFor(200)
  await afterHistoryWork(page)
  const switched = await page.evaluate(() => globalThis.conversationHistoryHarness.read())
  assert.equal(switched.conversationId, "cwc_b")
  assert.equal(switched.requests.length, 1, "nothing leaves on its own after the switch: B is not paged")
  assert.deepEqual(switched.entries, ["b2", "b3"], "B shows the page it opened with")
  assert.equal(switched.status, "partial")
  assert.deepEqual(
    switched.pages.filter((published: { conversationId: string }) => published.conversationId === "cwc_a"),
    [],
    "the late page from A was dropped, not merged",
  )
  // B's own climb reads B's own page.
  await page.evaluate(() => globalThis.conversationHistoryHarness.requestOlder())
  await page.waitForSelector('[data-status="complete"]', { state: "attached" })
  const state = await page.evaluate(() => globalThis.conversationHistoryHarness.read())
  assert.deepEqual(state.entries, ["b0", "b1", "b2", "b3"], "B's own history, read when asked")
  assert.deepEqual(state.requests.at(-1), { conversationId: "cwc_b", limit: 2, before: 2 })
  // And an unmount leaves no request to land.
  const before = state.requests.length
  await page.evaluate(() => globalThis.conversationHistoryHarness.unmount())
  await page.clock.runFor(200)
  await afterHistoryWork(page)
  assert.equal((await page.evaluate(() => globalThis.conversationHistoryHarness.read())).requests.length, before)
})
