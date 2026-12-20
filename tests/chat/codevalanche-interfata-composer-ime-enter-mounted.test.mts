/**
 * Audit interfață, composer: Enter care confirmă un candidat IME (japoneză,
 * chineză, coreeană) nu este „Trimite”.
 *
 * WebKit (aplicația macOS rulează în WKWebView) termină compunerea înainte de
 * keydown-ul lui Enter, deci evenimentul vine cu isComposing=false și
 * keyCode=229. Composerul verifica doar isComposing, așa că trimitea promptul
 * pe jumătate scris. Tab avea deja garda pentru 229; Enter nu.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium } from "@playwright/test"
import { onboardingBrowserBundle } from "../components/onboardingBrowserFixture.mts"
import { isCodevalancheKeyboardCompositionActive as composing } from "../../lib/ui/keyboard-surface-context.ts"

test("regula pură: keyCode 229 înseamnă compunere IME, chiar cu isComposing=false", () => {
  assert.equal(composing({ isComposing: false, keyCode: 229 }), true)
  assert.equal(composing({ nativeEvent: { isComposing: false, keyCode: 229 } }), true)
  assert.equal(composing({ nativeEvent: { isComposing: true } }), true)
  assert.equal(composing({ isComposing: false, keyCode: 13 }), false)
  assert.equal(composing({}), false)
})

const local = { id: "creator-local:dense", label: "Dense", modelChoice: { driverId: "creator-local", modelId: "dense", connectionId: "local-A", harnessId: "codex" } }
let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
after(async () => { await browser?.close() })

test("composerul real: Enter cu keyCode 229 nu trimite; Enter obișnuit trimite", async (t) => {
  browser ??= await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  const context = await browser.newContext(); t.after(() => context.close())
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== "http://127.0.0.1:4612") throw Error("Unexpected external request " + url.origin)
    if (url.pathname === "/fixture") return route.fulfill({ contentType: "text/html", body: "<div id=\"root\"></div>" })
    return route.fulfill({ contentType: "application/json", body: "{\"ok\":false}" })
  })
  const bundle = await onboardingBrowserBundle(`
    import React from 'react';import{createRoot}from'react-dom/client';
    import{useCodevalancheStudioComposerSubmitActions}from'@/app/studio/_components/useCodevalancheStudioComposerSubmitActions';
    const local=${JSON.stringify(local)};window.sent=[];
    function Composer(){
      const form=React.useRef(null),text=React.useRef(null),empty=React.useRef(null),owner=React.useRef({id:'fixture'});
      const [body,setBody]=React.useState('日本');
      const actions=useCodevalancheStudioComposerSubmitActions({input:{selectedWorkspace:{id:'workspace'},conversationId:'conversation',selectedChatModel:local,agentPrompt:body,chatInputRef:text,chatModelsStatus:'live',onChangeAgentPrompt:setBody,onComposerValidationError:()=>{},onStopAgentRun:()=>{},onRunAgentLoop:event=>{event.preventDefault();window.sent.push(text.current.value)}},composerKeymap:{},composerDensityScale:1,composerFormRef:form,fileInputRef:empty,folderInputRef:empty,voiceFinishRef:empty,voiceModeOwnerRef:owner,composerTriggerMenu:null,dismissComposerTriggerMenu:()=>{},focusComposerAt:()=>{},executeSlashCommand:()=>{},selectComposerWorkspace:()=>{},slashCommandOptions:[],slashCommandActiveIndex:0,slashCommandMenuOpen:false,slashCommandMenuRef:empty,setSlashCommandActiveIndex:()=>{},setSlashCommandTrigger:()=>{},isNewConversationDraft:false,isVoiceRecording:false,canSubmitPrompt:true,canQueuePrompt:false,canSubmitComposerPrompt:value=>value.trim().length>0,composerReadOnlyReason:null,composerReferenceBlockingNotice:null,composerAttachmentAffordance:{disabledReason:null},hasUploadingAttachments:false,fastModeAvailability:{available:false,bindingKey:null},fastModeBindingKey:null,fastModeEnabled:false,handleAdoptFolder:()=>{},handleCreateContextWorkspace:()=>{},selectDraftConversationWorkspace:()=>{},pendingFolderPath:null,setPendingFolderPath:()=>{},composerExecutionContext:{kind:'workspace'},setEnvironmentSelection:()=>{},previewAttachment:()=>{},closeAttachmentPreview:()=>{},adjustAttachmentPreviewZoom:()=>{}});
      return <form ref={form} onSubmit={actions.handleComposerFormSubmit}><textarea ref={text} value={body} onChange={e=>setBody(e.target.value)} onKeyDown={actions.handleComposerKeyDown}/><button type='submit'>Send</button></form>;
    }
    createRoot(document.getElementById('root')).render(<Composer/>);
  `, {
    "./useCodevalancheStudioComposerEditorLayout": "exports.useCodevalancheStudioComposerEditorLayout=()=>{}",
    "./useCodevalancheChatAttachmentPreview": "exports.useCodevalancheChatAttachmentPreviewLifecycle=()=>{}",
    "./CodevalancheComposerVoiceRecorder": "exports.finishCodevalancheVoiceRecordingThenSubmit=()=>{throw Error('unexpected voice operation')}",
  })
  await page.goto("http://127.0.0.1:4612/fixture"); await page.addScriptTag({ content: bundle })
  const box = page.getByRole("textbox"); await box.waitFor(); await box.focus()
  // What WebKit delivers when Enter picks the IME candidate: composition already ended, keyCode 229.
  await box.evaluate((element) => element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true })))
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.deepEqual(await page.evaluate(() => (window as any).sent), [], "confirmarea candidatului nu trimite promptul")
  await box.press("Enter")
  await page.waitForFunction(() => (window as any).sent.length === 1)
  assert.deepEqual(await page.evaluate(() => (window as any).sent), ["日本"])
  assert.deepEqual(errors, [])
})
