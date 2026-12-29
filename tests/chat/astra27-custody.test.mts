import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

const entry = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { flushSync } from "react-dom"
  import { TooltipProvider } from "@/components/ui/tooltip"
  import { CodevalancheStudioChatComposerView as Composer } from "@/app/studio/_components/CodevalancheStudioChatComposerView"
  import { useCodevalancheStudioComposerFooterLayout } from "@/app/studio/_components/useCodevalancheStudioComposerFooterLayout"
  import { readCodevalancheStudioNativePermissionCatalog } from "@/app/studio/_components/codevalancheStudioNativePermissionModel"
  import { AgentChatStopFeedbackContext as Stop } from "@/app/studio/_components/containers/agentChatStopFeedback"
  import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS as column } from "@/app/studio/_components/codevalancheStudioChatPanelShared"

  const noop = () => {}
  const owner = { tenantId:"tenant", userId:"person", workspaceId:"site", conversationId:"publish", runId:"working" }
  const card = { ...owner, status:"waiting", requestId:"first", agent:"Site assistant", purpose:"Publish the “Trails” site.",
    url:"https://deploy.example.org/projects/trails/releases/current" }
  const lab = window.lab = { card, calls:[], frames:[], reads:0, escaped:0, submits:0, unexpected:0, value: () => "sample+" + lab.nonce }
  lab.nonce = crypto.randomUUID()
  window.fetch = async url => {
    if (String(url).includes("/api/codevalanche-desktop/settings")) return Response.json({ ok:true, settings:{} })
    lab.unexpected++
    return Response.json({ok:false},{status:403})
  }
  for(const name of ["keydown","keyup","input","paste","beforeinput","change","copy","cut","drop"]) {
    document.addEventListener(name, e => { if (e.target.type === "password") lab.escaped++ })
  }
  lab.read = async scope => {
    lab.reads++
    if (lab.readFailure) throw Error("synthetic read failure")
    if (lab.noCard) return null
    const next = Object.keys(owner).every(k => scope[k] === owner[k]) ? {...lab.card} : null
    if (lab.holdRead) return new Promise(resolve => { lab.releaseRead = () => resolve(next) })
    return next
  }
  lab.answer = frame => {
    if (!(frame instanceof Uint8Array)) throw Error("expected a disposable IPC buffer")
    const metaEnd = 4 + new DataView(frame.buffer,frame.byteOffset).getUint32(0,false)
    const request = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(frame.subarray(4,metaEnd)))
    if (Object.keys(request).length !== Object.keys(lab.card).length ||
        Object.keys(lab.card).some(k => request[k] !== lab.card[k])) throw Error("unexpected custody metadata")
    const payload = frame.subarray(metaEnd)
    lab.frames.push(frame)
    lab.calls.push({ id:request.requestId, exact:new TextDecoder().decode(payload) === lab.value(), decline:metaEnd === frame.length })
    if (lab.refuse === "false") return Promise.resolve(false)
    if (lab.refuse) return Promise.reject(Error("synthetic refusal"))
    if (lab.holdAnswer) return new Promise(resolve => { lab.releaseAnswer = () => resolve(true) })
    return Promise.resolve(true)
  }
  window.codevalancheCustody = { pending:lab.read, answer:lab.answer }

  const modelChoice = {driverId:"codex", connectionId:"demo", modelId:"model", harnessId:"codex"}
  const model = {id:"codex:model", label:"Codex", provider:"codex", modelChoice}
  const catalog = readCodevalancheStudioNativePermissionCatalog({ok:true,harnessId:"codex",providerSupported:true,
    profiles:[":read-only",":workspace",":danger-full-access"].map(id=>({id,allowed:true,description:null}))})
  function Scene({options}) {
    const { composerFormRef, composerFooterLayout } = useCodevalancheStudioComposerFooterLayout()
    const chatInputRef = React.useRef(null), empty = React.useRef(null)
    const input = {
      composerDraftStorageSubject:{tenantId:owner.tenantId,userId:owner.userId},
      selectedWorkspace:{id:owner.workspaceId,name:"Trails",rootDir:"/synthetic"}, conversationId:owner.conversationId,
      admittedDesktopRunId:owner.runId, isRunningAgent:true, isSubmittingPrompt:false,
      desktopAgentProjection:{runId:owner.runId,status:"running_external_agent",runningExternalToolCallId:options.tool},
      chatInputRef, agentPrompt:"Keep the home page.", onChangeAgentPrompt:noop, onStopAgentRun:noop,
      onRunAgentLoop:noop, pendingAttachments:[], composerReferences:[], queuedPrompts:[], onAddAttachmentFiles:noop,
      selectedChatModel:model, selectedChatModelId:model.id, defaultChatModelId:model.id,
      nativePermissionCatalog:catalog, nativePermissionDiscoveryStatus:"ready", nativePermissionPolicyReady:true,
      nativePermissionVocabulary:null, nativePermissionPreferredProfileId:":danger-full-access",
      nativePermission:{contractId:"codex",value:":danger-full-access",native:{permissions:":danger-full-access"}},
      onSelectNativePermission:noop, onRetryNativePermissionDiscovery:noop, chatModelsStatus:"live",
      chatModelPickerOpen:false,onSetChatModelPickerOpen:noop,chatModelPickerRef:empty,
      orderedChatModelOptions:[model],nativeChatModelOptions:[model],chatModelAccountSelections:{},
      selectedChatModelShortLabel:"Codex", selectedChatModelTriggerShortLabel:"Codex",
      chatModelTriggerLabel:"Codex",chatModelTriggerTitle:"Codex", selectedChatModelIntelligence:"high",
      selectedChatModelIntelligenceLabel:"High",onSelectChatModelId:noop,onSetChatModelPickerView:noop,
      onSelectChatModelIntelligence:noop,onSelectChatModelWithIntelligence:noop,onRetryChatModels:noop,
      dictationOwnerId:"owner",onAppendVoiceTranscript:noop,...options.input,
    }
    return <Stop.Provider value={options.stop ?? null}><TooltipProvider>
      <main data-studio-viewport className="cv-visual-chat flex h-screen min-w-0 flex-col bg-[var(--cv-bg)] text-platform-body text-[var(--cv-fg)]">
        <h1 className="border-b border-[var(--cv-border-subtle)] px-4 py-3 font-semibold">Publish the site</h1>
        <div className={column+" min-h-0 flex-1 py-4"}>The deployment service needs a key to publish this version.</div>
        <Composer input={input} composerFormRef={composerFormRef} composerFooterLayout={composerFooterLayout}
          attachmentPreviewState={{}} projectContextOwner={{additionalFolderPaths:[],environmentSelection:null}}
          referenceActions={{setSlashCommandTriggerFromTextarea:noop,focusComposerAt:noop}}
          submitActions={{handleComposerFormSubmit:e=>{e.preventDefault();lab.submits++},handleComposerKeyDown:noop,
            handlePasteAttachment:noop, syncAgentPromptFromTextarea:noop, stopOrRedirect:noop}}
          canQueuePrompt={true} canSubmitPrompt={true} composerReadOnlyReason={null} composerTextareaDisabled={false}
          composerAttachmentAffordance={{enabled:true,disabledReason:null}} composerBannerStack={[]} composerReferenceEntries={[]}
          fastModeAvailability={{available:false}} fastModeEnabled={false} fileInputRef={empty} folderInputRef={empty}
          isNewConversationDraft={false} isVoiceRecording={false} showProjectPicker={false}
          runPlanHudView={{visible:false}} selectedChatModelBaseEffortLevels={["high"]} selectedChatModelEffortLevels={["high"]}
          slashCommandOptions={[]} slashMenuCommands={[]} slashCommandMenuRef={empty} slashCommandMenuOpen={false}
          studioTranslator={{t:key=>key}} voiceDictation={{engine:{kind:"local"},voiceModePreferences:{}}}
          voiceFinishRef={empty} voiceModeReplyRef={empty} voiceModeOwnerId="owner"/>
      </main>
    </TooltipProvider></Stop.Provider>
  }
  const root = createRoot(document.getElementById("root"))
  lab.show = (options = {}) => flushSync(() => root.render(options.unmount ? null : <Scene options={options}/>))
  lab.show()
  window.__ready = true
`

async function mount(t: TestContext) {
  const { page, errors } = await mountMotionRegression(t, {
    entry,
    stubsBySpec: { "next/navigation": "exports.useRouter=()=>({});exports.useSearchParams=()=>new URLSearchParams()" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr"; exports.readCodevalancheTextDirection=()=>"ltr"; exports.getCodevalancheLocalizationSnapshot=()=>({translator:{t:key=>key,formattingLocale:"en"}})',
      "app/studio/_components/CodevalancheStudioCompanionMount": "exports.CodevalancheStudioCompanionMount=()=>null",
      "app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog": "exports.CodevalancheStudioChatAttachmentPreviewDialog=()=>null",
      "app/studio/_components/CodevalancheStudioComposerBannerStack": "exports.CodevalancheStudioComposerBannerStack=()=>null",
      "app/studio/_components/CodevalancheStudioComposerEnvironmentPicker": "exports.CodevalancheStudioComposerEnvironmentPicker=()=>null",
      "app/studio/_components/CodevalancheStudioChatProjectContextPicker": "exports.CodevalancheStudioChatProjectContextPicker=()=>null",
      "app/studio/_components/CodevalancheStudioSlashCommandMenu": "exports.CodevalancheStudioSlashCommandMenu=()=>null",
      "app/studio/_components/useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites=()=>({version:1,items:[]})",
      "app/studio/_components/useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>false",
      "app/studio/_components/CodevalancheComposerVoiceMode": 'exports.CodevalancheComposerVoiceMode=p=>p.renderIdle({start(){},shortcutLabel:null,noticeId:"local"})',
      "app/studio/_components/CodevalancheComposerVoiceRecorder": "exports.CodevalancheComposerVoiceRecorder=()=>null",
    },
  }, {
    baselineSha: "70f0768a0ce3945777c5dc41954de6fbfa31d80a",
    baselineFiles: ["app/studio/_components/CodevalancheStudioChatComposerView.tsx"],
    origin: "https://codevalanche-component.test", language: "en", theme: "light", viewport: { width: 900, height: 640 },
    fakeClock: true,
  })
  page.setDefaultTimeout(4500)
  await page.emulateMedia({ reducedMotion: "reduce" })
  const settle = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const show = async (options: Record<string, unknown> = {}) => {
    await page.evaluate(options => Reflect.get(window, "lab").show(options), options)
    await settle()
  }
  const shots = async (state: string) => {
    for (const width of [900, 340]) for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 640 })
      await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme)
      await settle()
      if (getEnvironment().ASTRA_SHOTS) await page.screenshot({
        path: getEnvironment().ASTRA_SHOTS + "/custody-" + state + "-" + theme + "-" + width + ".png", animations: "disabled",
      })
      const geometry = await page.evaluate(() => {
        const card = document.querySelector("input[type=password]")?.closest("section")
        const form = document.querySelector("form")!
        return document.documentElement.scrollWidth <= innerWidth && (!card || (
          card.scrollWidth <= card.clientWidth && card.getBoundingClientRect().bottom <= form.getBoundingClientRect().top &&
          card.getBoundingClientRect().top >= 0 && card.scrollHeight <= card.clientHeight))
      })
      assert.ok(geometry, state + " " + theme + " " + width)
    }
  }
  const field = page.getByLabel("Password or API key", { exact: true }).and(page.locator("input"))
  const allow = page.getByRole("button", { name: "Allow", exact: true })
  const decline = page.getByRole("button", { name: "Decline", exact: true })
  const calls = () => page.evaluate(() => Reflect.get(window, "lab").calls)
  const erased = () => page.evaluate(() => Reflect.get(window, "lab").frames.map((frame: Uint8Array) =>
    frame.length > 4 && frame.every(byte => byte === 0)))
  const fill = () => field.evaluate(node => {
    const input = node as HTMLInputElement
    input.focus()
    input.value = Reflect.get(window, "lab").value()
    input.dispatchEvent(new InputEvent("input", { bubbles:true, inputType:"insertText" }))
  })
  await page.locator("form textarea").first().waitFor()
  await settle()
  return { page, errors, field, allow, decline, show, shots, settle, calls, fill, erased }
}

test("the full-access composer keeps one private decision outside the draft, with keyboard access", async t => {
  const { page, errors, field, allow, decline, shots, calls, fill, show, erased } = await mount(t)
  assert.match(await page.getByTestId("codevalanche-native-permission-picker").getAttribute("aria-label") ?? "", /Full access|danger/iu)
  if (await field.count()) await field.focus()
  await shots("request")
  assert.equal(await field.count(), 1, "the admitted run must have exactly one password field")
  const prompt = page.getByRole("region", { name: "Password or API key", exact: true })
  assert.equal(await prompt.getByRole("button").count(), 2)
  assert.equal(await prompt.locator("a,img").count(), 0)
  assert.deepEqual(await prompt.locator("bdi").allTextContents(), ["Site assistant", "Publish the “Trails” site.",
    "https://deploy.example.org/projects/trails/releases/current"])
  assert.ok(await field.evaluate(node => node instanceof HTMLInputElement && node.type === "password" &&
    node.autocomplete === "off" && !node.form && !node.name && !!node.getAttribute("aria-describedby")))
  assert.ok(await allow.isDisabled())
  const formatHint = page.getByText("Use up to 4,096 printable ASCII characters without spaces.", {exact:true})
  for (const invalid of ["two words", "café", "x".repeat(4097)]) {
    await field.fill(invalid)
    await formatHint.waitFor()
    assert.ok(await allow.isDisabled() && await decline.isEnabled())
    assert.equal(await field.getAttribute("aria-invalid"), "true")
    assert.ok(await field.evaluate(node => (node.getAttribute("aria-describedby") ?? "").split(" ")
      .some(id => document.getElementById(id)?.getAttribute("role") === "alert")))
    await field.press("Enter")
    assert.deepEqual(await calls(), [])
  }
  await field.fill("x".repeat(4096))
  assert.ok(await allow.isEnabled())
  await field.fill("")
  assert.ok(await allow.isDisabled())
  assert.equal(await formatHint.count(), 0)
  await field.press("a")
  await field.press("Backspace")
  await field.press("Enter")
  await field.evaluate(node => {
    const data = new DataTransfer()
    data.setData("text/plain", Reflect.get(window, "lab").value())
    node.dispatchEvent(new ClipboardEvent("paste", { bubbles:true, clipboardData:data }))
  })
  await fill()
  await field.press("Control+Enter")
  await allow.evaluate(node => (node as HTMLButtonElement).click())
  await decline.evaluate(node => (node as HTMLButtonElement).click())
  assert.deepEqual(await calls(), [], "an untrusted click cannot answer")
  await page.evaluate(() => { Reflect.get(window, "lab").holdAnswer = true })
  await field.press("Tab")
  assert.ok(await allow.evaluate(node => node === document.activeElement))
  await page.keyboard.press("Enter")
  assert.ok(await field.evaluate(el => (el as HTMLInputElement).value === ""))
  assert.ok(await allow.isDisabled() && await decline.isDisabled())
  assert.deepEqual(await erased(), [false])
  await page.evaluate(() => Reflect.get(window, "lab").releaseAnswer())
  await page.getByText("Allowed once", { exact:true }).waitFor()
  assert.equal(await prompt.count(), 0)
  assert.deepEqual(await erased(), [true])
  await page.clock.runFor(3100)
  assert.equal(await field.count(), 0, "a late waiting snapshot cannot reopen a resolved request")
  assert.deepEqual(await calls(), [{ id:"first", exact:true, decline:false }])
  const verdict = async (label: string) => {
    const row = page.locator('[role="status"]').filter({hasText:label})
    assert.deepEqual(await row.allTextContents(), [label])
    assert.equal(await field.count(), 0)
    assert.equal(await formatHint.count(), 0)
    assert.ok(await page.evaluate(() => {
      const lab = Reflect.get(window, "lab")
      const row = [...document.querySelectorAll('[role="status"]')].find(node => /Allowed once|Declined/u.test(node.textContent ?? ""))
      const markup = row?.outerHTML ?? ""
      return !!row && ![lab.value(), lab.value().slice(-6), lab.card.url, lab.card.purpose, lab.card.agent]
        .some(value => markup.includes(value)) && !document.querySelector('input[type="password"]')
    }))
  }
  await page.evaluate(() => { Reflect.get(window,"lab").noCard = true })
  await show({tool:"no-longer-pending"})
  await verdict("Allowed once")
  await page.evaluate(() => { Reflect.get(window,"lab").readFailure = true })
  await show({tool:"failed-read"})
  await verdict("Allowed once")
  await shots("allowed")

  await page.evaluate(() => {
    const lab = Reflect.get(window, "lab")
    lab.noCard = lab.readFailure = false
    lab.holdAnswer = false
    lab.card = {...lab.card, requestId:"second", agent:"**A**", purpose:'<a href="#x">Publish</a>'}
  })
  await show({ tool:"second" })
  await field.waitFor()
  assert.equal(await prompt.locator("a").count(), 0)
  assert.equal(await prompt.locator("bdi").nth(1).textContent(), '<a href="#x">Publish</a>')
  assert.ok(await field.evaluate(el => (el as HTMLInputElement).value === ""))
  await fill()
  await field.press("Tab")
  await page.keyboard.press("Tab")
  assert.ok(await decline.evaluate(node => node === document.activeElement))
  await page.keyboard.press("Space")
  await page.getByText("Declined", { exact:true }).waitFor()
  assert.equal(await prompt.count(), 0)
  assert.deepEqual(await erased(), [true, true])
  assert.deepEqual(await calls(), [{ id:"first", exact:true, decline:false }, { id:"second", exact:false, decline:true }])
  const ended = {isRunningAgent:false,admittedDesktopRunId:null,desktopAgentProjection:null}
  await show({input:{desktopAgentProjection:{runId:"working",status:"running",nativeRunStatus:"finished"}}})
  await verdict("Declined")
  await show({input:ended})
  await verdict("Declined")
  const readsAtEnd = await page.evaluate(() => Reflect.get(window,"lab").reads)
  await page.clock.runFor(6100)
  assert.equal(await page.evaluate(() => Reflect.get(window,"lab").reads), readsAtEnd)
  await shots("declined")
  await show({input:{admittedDesktopRunId:"next",desktopAgentProjection:{runId:"next",status:"running"}}})
  const oldDecision = page.getByText("Declined", {exact:true})
  assert.equal(await oldDecision.count(), 0)
  await show({input:ended})
  assert.equal(await oldDecision.count(), 0)
  await page.evaluate(() => { Reflect.get(window,"lab").card.status = "declined" })
  for (const replacement of [
    {conversationId:"another"}, {selectedWorkspace:{id:"other",name:"Other",rootDir:"/other"}},
    {composerDraftStorageSubject:{tenantId:"tenant",userId:"other"}},
    {composerDraftStorageSubject:{tenantId:"other",userId:"person"}},
  ]) {
    await show()
    await verdict("Declined")
    await show({input:{...ended,...replacement}})
    assert.equal(await oldDecision.count(), 0)
    await show({input:ended})
    assert.equal(await oldDecision.count(), 0)
  }
  assert.equal((await calls()).length, 2)
  assert.equal(await field.count(), 0)
  assert.equal(await page.locator("form textarea").first().inputValue(), "Keep the home page.")
  assert.deepEqual(await page.evaluate(() => {
    const lab = Reflect.get(window, "lab")
    const surfaces = [document.documentElement.outerHTML, document.title, JSON.stringify(localStorage), JSON.stringify(sessionStorage)]
    return { leaked:surfaces.some(s => [lab.value(), btoa(lab.value()), encodeURIComponent(lab.value())].some(value => s.includes(value))), events:lab.escaped,
      submits:lab.submits, unexpected:lab.unexpected }
  }), { leaked:false, events:0, submits:0, unexpected:0 })
  assert.deepEqual(errors, [])
})

test("private input is erased on Stop, completion, scope loss, replacement and teardown without replying", async t => {
  const { page, errors, field, show, calls, fill, settle } = await mount(t)
  assert.equal(await field.count(), 1, "the admitted run must own the prompt before interruption")
  for (const change of [
    { stop:"working" }, { input:{ isRunningAgent:false } }, { input:{ admittedDesktopRunId:null } },
    { input:{ desktopAgentProjection:{runId:"working",status:"running",nativeRunStatus:"finished"} } },
    { input:{ desktopAgentProjection:{runId:"working",status:"cancel_requested"} } },
    { input:{ desktopAgentProjection:{runId:"another",status:"running"} } },
    { input:{ composerDraftStorageSubject:null } }, { input:{ composerDraftStorageSubject:{ tenantId:"other",userId:"person" } } },
    { input:{ composerDraftStorageSubject:{ tenantId:"tenant",userId:"other" } } },
    { input:{ selectedWorkspace:{id:"other",name:"Other",rootDir:"/other"} } }, { input:{ conversationId:"another" } },
    { input:{ admittedDesktopRunId:"another",desktopAgentProjection:{runId:"another",status:"running"} } },
    { unmount:true },
  ]) {
    await fill()
    const old = await field.elementHandle()
    await show(change)
    assert.equal(await field.count(), 0)
    assert.ok(await old.evaluate(el => !el.isConnected && (el as HTMLInputElement).value === ""))
    await old.dispose()
    await show()
    await field.waitFor()
    assert.ok(await field.evaluate(el => (el as HTMLInputElement).value === ""))
  }
  await fill()
  await page.evaluate(() => { Reflect.get(window, "lab").card.url += "/other" })
  await show({ tool:"changed" })
  assert.equal(await field.count(), 0, "an altered URL needs a new request")
  await page.evaluate(() => { Reflect.get(window, "lab").card.requestId = "replacement" })
  await page.clock.runFor(3100)
  await field.waitFor()
  assert.ok(await field.evaluate(el => (el as HTMLInputElement).value === ""))
  await fill()
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")))
  await settle()
  assert.equal(await field.count(), 0)
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")))
  await field.waitFor()
  assert.ok(await field.evaluate(el => (el as HTMLInputElement).value === ""))
  await page.evaluate(() => { Reflect.get(window, "lab").holdRead = true })
  await show({ tool:"in-flight" })
  await show({ stop:"working" })
  const reads = await page.evaluate(() => {
    const lab = Reflect.get(window,"lab")
    lab.releaseRead()
    return lab.reads
  })
  await page.clock.runFor(6100)
  assert.equal(await page.evaluate(() => Reflect.get(window,"lab").reads), reads)
  assert.equal(await field.count(), 0)
  assert.deepEqual(await calls(), [])
  assert.deepEqual(errors, [])
})

test("a failed private decision clears the value and a delayed response cannot answer the next card", async t => {
  const { page, errors, field, allow, fill, show, calls, settle, erased } = await mount(t)
  assert.equal(await field.count(), 1, "the admitted run must own a private decision")
  await page.evaluate(() => { Reflect.get(window, "lab").refuse = true })
  await fill()
  await allow.click()
  await page.getByText("Couldn’t confirm your choice. The field has been cleared.").waitFor()
  assert.deepEqual(await erased(), [true])
  assert.ok(await field.evaluate(el => (el as HTMLInputElement).value === "" && el === document.activeElement))
  assert.ok(await allow.isDisabled())
  await page.evaluate(() => { Reflect.get(window, "lab").refuse = "false" })
  await fill()
  await allow.click()
  await settle()
  assert.deepEqual(await erased(), [true, true])
  assert.ok(await allow.isDisabled())
  await page.evaluate(() => { Object.assign(Reflect.get(window, "lab"), {refuse:false, holdAnswer:true}) })
  await fill()
  await allow.click()
  await page.evaluate(() => { Reflect.get(window, "lab").card.requestId = "replacement" })
  await show({ tool:"new" })
  await page.evaluate(() => Reflect.get(window, "lab").releaseAnswer())
  await settle()
  assert.deepEqual(await erased(), [true, true, true])
  assert.ok(await field.evaluate(el => (el as HTMLInputElement).value === "" && !(el as HTMLInputElement).disabled))
  assert.equal(await page.getByText("Allowed once", {exact:true}).count(), 0)
  assert.deepEqual((await calls()).map((entry: { id: string }) => entry.id), ["first", "first", "first"])
  await page.evaluate(() => { Reflect.get(window, "lab").card.agent = "another" })
  await show({ tool:"mismatch" })
  assert.equal(await field.count(), 0)
  await page.evaluate(() => { Object.assign(Reflect.get(window, "lab").card, {requestId:"foreign",runId:"other"}) })
  await show({ tool:"foreign" })
  assert.equal(await field.count(), 0)
  // The already initiated click can be acknowledged after the terminal
  // update. There is still no input and no way to repeat that decision.
  await page.evaluate(() => {
    const lab = Reflect.get(window, "lab")
    Object.assign(lab.card, {requestId:"closing",runId:"working",agent:"Site assistant"})
    lab.holdAnswer = true
  })
  await show({tool:"closing"})
  await fill()
  await allow.click()
  await show({input:{isRunningAgent:false,admittedDesktopRunId:null,desktopAgentProjection:null}})
  assert.equal(await field.count(), 0)
  await page.evaluate(() => Reflect.get(window, "lab").releaseAnswer())
  await page.getByText("Allowed once", {exact:true}).waitFor()
  assert.equal(await field.count(), 0)
  assert.deepEqual(await erased(), [true, true, true, true])
  assert.deepEqual((await calls()).map((entry: { id: string }) => entry.id), ["first", "first", "first", "closing"])
  assert.deepEqual(errors, [])
})
