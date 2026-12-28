import assert from "node:assert/strict"
import { test } from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import labels from "../../../lib/localization/texts/en/studio.json" with { type: "json" }

// Start at the panel. It computes the draft flag and resolves the permission
// harness, then passes both through ComposerView to the actual "+" dropdown.
const entry = `
  import React, { createRef } from "react"
  import { flushSync } from "react-dom"
  import { createRoot } from "react-dom/client"
  import { TooltipProvider } from "@/components/ui/tooltip"
  import { CodevalancheStudioChatPanel } from "@/app/studio/_components/CodevalancheStudioChatPanel"
  import { applyCodevalancheStudioModelHarnessSelections } from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
  import { buildCodevalancheAgentDefaultChoice, readCodevalancheRunModelChoice } from "@/lib/ai/codevalancheAgentDefaultChoice"
  import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes"

  const root = createRoot(document.querySelector("main"))
  const workspace = { id: "ws", name: "Fixture", rootDir: "/fixture", gitInitialized: false }
  const noop = () => {}
  const models = [
    ["codex", "gpt-6-sol", "codex"],
    ["anthropic-cli", "claude-sonnet-4-6", "claude-code"],
    ["gemini", "auto", "gemini-cli"],
    ["acp", "local-model", "acp"],
  ].map(([driverId, modelId, harnessId]) => {
    const read = readCodevalancheRunModelChoice({connectionId: "fixture-" + driverId, driverId, modelId, harnessId})
    if (read.kind !== "resolved") throw Error("Invalid " + driverId + " binding")
    const [option] = applyCodevalancheStudioModelHarnessSelections([{
      id: driverId + ":" + modelId, label: modelId, provider: driverId, providerStatus: "ready",
      modelChoice: read.choice, harnessAvailability: [{ harnessId, executable: true, reason: null }],
    }], {[driverId]:harnessId})
    if (!option.modelChoice) throw Error("Unbound " + driverId)
    return option
  })
  let generation = 0
  window.mount = ({ driver = "codex", run = driver, nativeDefault, draft, busy, host = true, subject = true, readOnly }) => {
    const model = nativeDefault ? null : models.find(m => m.provider === driver)
    const binding = models.find(m => m.provider === run)?.modelChoice
    const choice = nativeDefault ? buildCodevalancheAgentDefaultChoice({
      driverId:binding.driverId, connectionId:binding.connectionId, harnessId:binding.harnessId
    }) : binding
    const label = model?.label ?? driver
    const conversationId = draft ? DRAFT_WORKSPACE_CONVERSATION_ID : "saved"
    window.calls = []
    window.codevalancheDesktop = host ? { realBrowserControl: async request => {
      window.calls.push(request)
      if (request.op === "inspect") return {ok:true, browsers:[], profiles:[{browser:"chrome", profile:"fixture-profile"}]}
      return {ok:true, active:null}
    }} : {}
    const input = {
      selectedWorkspace: workspace, workspaces:[workspace], conversationId,
      conversation: draft ? null : {id:conversationId, entries:[]},
      composerDraftStorageSubject:subject ? {tenantId:"fixture-tenant",userId:"fixture-user"} : undefined,
      agentLoopHistory:[], sourceDecisionDiagnostics:[], latestRun:null, runPlan:{planId:null,steps:[]}, localEntries:[],
      pendingPrompt:null, pendingPromptAttachments:[], desktopAgentProjection:null, desktopAgentRunHistory:[],
      queuedPrompts:busy === "queue" ? [{id:"later",body:"later",attachments:[],createdAt:"2026-01-01T00:00:00Z"}] : [],
      isRunningAgent:busy === "running", isSubmittingPrompt:busy === "submitting",
      readOnlyReason: readOnly ? "Read only" : null,
      chatModelNotices:[], providerUsageLimitFlags:{}, conversationGoals:[], collapsedChangedFilesByMessageId:{},
      chatScrollRef:createRef(), anchorSpacerRef:createRef(), chatInputRef:createRef(), chatModelPickerRef:createRef(),
      agentPrompt:"", composerReferences:[], pendingAttachments:[], onChangeAgentPrompt:noop, onScroll:noop,
      onRunAgentLoop:noop, onStopAgentRun:noop, onChangeComposerReferences:noop, onAddAttachmentFiles:noop,
      onSelectNativePermission:noop, onSelectChatModelIntelligence:noop, onSelectChatModelWithIntelligence:noop,
      runningMode:"write", runningStatusLabel:"", runningElapsedMs:0, chatModelFallbackNote:"", chatModelPickerView:"root",
      followUpCapability:{effectiveBehavior:"queue",steerSupported:false,unsupportedReason:null},
      onSetChatModelPickerOpen:noop, onSetChatModelPickerView:noop, onSelectChatModelId:noop,
      chatModelsStatus:"live", chatModelPickerOpen:false, orderedChatModelOptions:models, nativeChatModelOptions:models,
      selectedChatModel:model, selectedChatModelId:model?.id, selectedChatRunModelChoice:choice,
      selectedChatModelShortLabel:label, selectedChatModelTriggerShortLabel:label,
      chatModelTriggerLabel:label, chatModelTriggerTitle:label, availableChatModelIntelligenceSet:new Set(),
      chatModelAccountSelections:{}, desktopModeEnabled:true, nativePermissionPolicyReady:true,
    }
    flushSync(() => root.render(<TooltipProvider><CodevalancheStudioChatPanel key={++generation} {...input}/></TooltipProvider>))
  }
`

test("Studio + opens connected browser only for supported harnesses and gates profile selection by chat state", async t => {
  const bundle = await build({
    stdin:{contents:entry, loader:"tsx", resolveDir:process.cwd()},
    bundle:true, write:false, jsx:"automatic", platform:"browser", format:"esm", minify:true,
    loader:{".css":"empty"}, define:{"process.env.NODE_ENV":'"production"', "process.env":"{}"},
    plugins:[{ name:"local-studio", setup(builder) {
      // English is bundled by default. Omit lazy language packs and the unrelated transcript.
      builder.onLoad({filter:/localization[\\/]generated[\\/]loaders\.ts$/}, () => ({contents:"export const GENERATED_LANGUAGE_LOADERS = {}"}))
      builder.onLoad({filter:/CodevalancheStudioChatTranscriptView\.tsx$/}, () => ({contents:"export const CodevalancheStudioChatTranscriptView = () => null"}))
      builder.onLoad({filter:/next[\\/]navigation\.js$/}, () => ({contents:'export const useRouter = () => ({}), usePathname = () => "/studio", useSearchParams = () => new URLSearchParams()'}))
    }}],
  })
  const browser = await chromium.launch({headless:true})
  t.after(() => browser.close())
  const page = await browser.newPage({locale:"en-US"})
  page.setDefaultTimeout(15000)
  const errors = []
  page.on("pageerror", e => errors.push(e.stack ?? e.message))
  page.on("console", event => { if (event.type() === "error") errors.push(event.text()) })
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({contentType:"text/html", body:'<!doctype html><main style="width:760px;margin:180px auto"></main>'})
    : route.fulfill({json:{ok:true,settings:{}}}))
  await page.goto("http://127.0.0.1/studio")
  await page.addScriptTag({type:"module", content:bundle.outputFiles[0].text})
  await page.waitForFunction(() => !!window.mount)
  const add = page.getByRole("button", {name:labels["studio.core.openAddMenu"],exact:true})
  const connect = page.getByRole("menuitem", {name:labels["studio.connectedBrowser.title"],exact:true})
  const picker = page.getByTestId("connected-browser-picker")
  const use = picker.getByRole("button", {name:labels["studio.connectedBrowser.use"],exact:true})
  async function mount(options) {
    await page.evaluate(input => window.mount(input), options)
    assert.deepEqual(errors, [])
    await add.waitFor()
  }
  async function open(options) {
    await mount(options)
    await add.click()
    await connect.click()
    await picker.waitFor()
  }
  async function dismiss(locator) {
    await page.keyboard.press("Escape")
    await locator.waitFor({state:"detached"})
  }

  for (const driver of ["codex","anthropic-cli","gemini"]) {
    await open({driver})
    await use.waitFor()
    await use.click()
    await picker.waitFor({state:"detached"})
    const starts = await page.evaluate(() => window.calls.filter(c => c.op === "start").map(
      ({workspaceId,conversationId,profile}) => [workspaceId,conversationId,profile]))
    assert.deepEqual(starts, [["ws","saved","fixture-profile"]], driver)
    await open({driver,nativeDefault:true})
    await use.waitFor()
    await dismiss(picker)
  }
  for (const options of [{draft:true},{busy:"running"},{busy:"queue"},{busy:"submitting"}]) {
    await open(options)
    await picker.getByText(labels[options.draft ? "studio.connectedBrowser.draft" : "studio.connectedBrowser.running"], {exact:true}).waitFor()
    await page.waitForFunction(() => window.calls.some(c => c.op === "inspect"))
    assert.equal(await use.count(), 0)
    const ops = await page.evaluate(() => window.calls.map(c => c.op))
    assert.ok(ops.every(op => op === "inspect" || (!options.draft && op === "status")))
    await dismiss(picker)
  }
  await open({driver:"gemini",run:null})
  await use.waitFor()
  await dismiss(picker)
  for (const options of [{driver:"acp"},{driver:"codex",run:"acp"},{host:false},{subject:false}]) {
    await mount(options)
    await add.click()
    const menu = page.getByRole("menu")
    await menu.waitFor()
    assert.equal(await connect.count(), 0)
    await dismiss(menu)
  }
  await mount({readOnly:true})
  assert.equal(await add.isDisabled(), true)
  assert.deepEqual(errors, [])
})
