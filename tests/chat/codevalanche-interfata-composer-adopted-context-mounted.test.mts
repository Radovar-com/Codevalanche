import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium } from "@playwright/test"
import { onboardingBrowserBundle } from "../components/onboardingBrowserFixture.mts"

import type { CodevalancheComposerExecutionContext } from "../../lib/codevalanche/workspace/workspaceExecutionContext.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID as draft } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

const chosen: CodevalancheComposerExecutionContext = { additionalFolderPaths: ["C:/lab/docs"], environment: { kind: "existing-worktree", path: "C:/lab/chosen" } }
const manual: CodevalancheComposerExecutionContext = { additionalFolderPaths: [], environment: null }
const another: CodevalancheComposerExecutionContext = { additionalFolderPaths: ["C:/lab/notes"], environment: { kind: "new-worktree", branch: "review", startPoint: "HEAD" } }
const key = "codevalanche-studio:submit-after-adopt"
const old = "codevalanche-studio:context-after-adopt"
let bundle: string
const local = { id: "creator-local:dense", label: "Dense", modelChoice: { driverId: "creator-local", modelId: "dense", connectionId: "local-A", harnessId: "codex" } }
let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
after(async () => { await browser?.close() })

async function open(t: import("node:test").TestContext, failure = "", initial = chosen) {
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
  bundle ??= await onboardingBrowserBundle(`
    import React from 'react';import{createRoot}from'react-dom/client';
    import{useCodevalancheStudioComposerSubmitActions}from'@/app/studio/_components/useCodevalancheStudioComposerSubmitActions';
    import{useCodevalancheComposerProjectContext}from'@/app/studio/_components/useCodevalancheComposerProjectContext';
    import{seedCodevalancheStudioFirstRunComposerDraft}from'@/app/studio/_components/codevalancheStudioFirstRunPromptSeed';
    import{beginCodevalancheDesktopModelsAuthorityRead,publishCodevalancheDesktopModelsAuthorityRead}from'@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot';
    const local=${JSON.stringify(local)},subject={tenantId:'fixture',userId:'fixture'};
    const key=${JSON.stringify(key)},old=${JSON.stringify(old)};
    const {failure,initial}=window.fixture;
    const originalSet=Storage.prototype.setItem,originalRemove=Storage.prototype.removeItem,originalGet=Storage.prototype.getItem;
    window.writes=[];window.removals=0;window.requests=[];window.oldReads=0;
    Storage.prototype.setItem=function(k,value){
      if(this===sessionStorage && (k===key || k===old)){
        window.writes.push([k,value]);
        if(failure==="save-submit" || (failure==="save-context" && value.includes('"executionContext"')) ||
           (failure==="deny" && window.removals && !window.recovered)) throw new DOMException("quota","QuotaExceededError");
      }
      return originalSet.call(this,k,value);
    };
    Storage.prototype.removeItem=function(k){
      if(this===sessionStorage && k===key && window.arrived) {
        window.removals++;
        if(failure==="silent" && !window.recovered) return;
        if((failure==="remove-submit" && window.removals===1) || (failure==="twice" && window.removals<=2) ||
           (failure==="deny" && !window.recovered)) throw new DOMException("access","SecurityError");
      }
      return originalRemove.call(this,k);
    };
    Storage.prototype.getItem=function(k){
      if(this===sessionStorage && k===key && window.arrived && failure==="read-denied" && !window.recovered)
        throw new DOMException("access","SecurityError");
      if(this===sessionStorage && k===old && ++window.oldReads===1 && failure==="read-old")
        throw new DOMException("access","SecurityError");
      return originalGet.call(this,k);
    };
    window.onboard=()=>seedCodevalancheStudioFirstRunComposerDraft({subject,workspaceId:"workspace",conversationId:"draft-new",prompt:"new task",sendOnOpen:true,modelBinding:{modelId:local.id,modelChoice:local.modelChoice,catalogGeneration:"world"}});
    publishCodevalancheDesktopModelsAuthorityRead({readSeq:beginCodevalancheDesktopModelsAuthorityRead(),answer:{models:[]},generation:'world',fallbackReason:null,answerError:null});
    window.contexts=[];
    let deferred = false;
    const preparation = {
      readPhase: () => deferred ? "ready" : "editing",
      defer(event,resume) {
        if (deferred) return false;
        deferred = true;
        event.preventDefault();
        const form=event.currentTarget;
        requestAnimationFrame(()=>resume(form));
        return true;
      }
    };
    function Composer({workspaceId,conversationId,words,ready}){
      const form=React.useRef(null),text=React.useRef(null),empty=React.useRef(null),owner=React.useRef({id:'fixture'});
      const [body,setBody]=React.useState(words);window.setBody=setBody;
      const [enabled,enable]=React.useState(ready);window.enable=enable;
      const [picked,setPicked]=React.useState(workspaceId==="source"?initial:${JSON.stringify(manual)});window.pick=setPicked;
      const input={selectedWorkspace:{id:workspaceId},conversationId,selectedChatModel:local,agentPrompt:body,chatInputRef:text,
        composerExecutionContext:picked,chatModelsStatus:'live',onChangeAgentPrompt:setBody,onComposerValidationError:()=>{},onStopAgentRun:()=>{},
        onRunAgentLoop:(event,fast,context)=>{event.preventDefault();window.contexts.push(context.executionContext);window.requests.push([workspaceId,conversationId,body])}};
      const project=useCodevalancheComposerProjectContext(input,{push:href=>{window.route=href}});
      const actions=useCodevalancheStudioComposerSubmitActions({input,...project,
        submitPreparation:failure==="defer-once"&&workspaceId!=="source"?preparation:undefined,
        composerKeymap:{},composerDensityScale:1,composerFormRef:form,fileInputRef:empty,folderInputRef:empty,voiceFinishRef:empty,voiceModeOwnerRef:owner,
        composerTriggerMenu:null,dismissComposerTriggerMenu:()=>{},focusComposerAt:()=>{},executeSlashCommand:()=>{},selectComposerWorkspace:()=>{},
        slashCommandOptions:[],slashCommandActiveIndex:0,slashCommandMenuOpen:false,slashCommandMenuRef:empty,setSlashCommandActiveIndex:()=>{},setSlashCommandTrigger:()=>{},
        isNewConversationDraft:true,isVoiceRecording:false,canSubmitPrompt:enabled&&body.trim().length>0,canQueuePrompt:false,canSubmitComposerPrompt:()=>enabled&&body.trim().length>0,
        composerReadOnlyReason:null,composerReferenceBlockingNotice:null,composerAttachmentAffordance:{disabledReason:null},hasUploadingAttachments:false,
        fastModeAvailability:{available:false,bindingKey:null},fastModeBindingKey:null,fastModeEnabled:false,
        previewAttachment:()=>{},closeAttachmentPreview:()=>{},adjustAttachmentPreviewZoom:()=>{}});
      return <form ref={form} onSubmit={actions.handleComposerFormSubmit}><textarea ref={text} value={body} onChange={e=>setBody(e.target.value)}/><button type="button" onClick={()=>project.handleAdoptFolder("C:/lab/root")}>Choose</button><button type='submit'>Send</button></form>;
    }
    let mount=0;
    const root=createRoot(document.getElementById("root"));
    window.mount=(workspaceId,conversationId,words,ready)=>{
      window.arrived=workspaceId!=="source";
      root.render(<Composer key={++mount} {...{workspaceId,conversationId,words,ready}}/>);
    };
    window.mount("source","draft-new","first task",true);
  `, {
    "./codevalancheStudioWorkspaceCreateOnce.ts": "exports.createCodevalancheStudioWorkspaceOnce=async ({rootDir})=>{window.created=rootDir;return Response.json({workspace:{id:'workspace'}})}",
    "./codevalancheStudioNewTaskDraftCarry": "exports.carryCodevalancheStudioNewTaskDraft=()=>{throw Error('unexpected project switch')}",
    "./useCodevalancheStudioComposerEditorLayout": "exports.useCodevalancheStudioComposerEditorLayout=()=>{}",
    "./useCodevalancheChatAttachmentPreview": "exports.useCodevalancheChatAttachmentPreviewLifecycle=()=>{}",
    "./CodevalancheComposerVoiceRecorder": "exports.finishCodevalancheVoiceRecordingThenSubmit=()=>{throw Error('unexpected voice operation')}",
  })
  await page.goto("http://127.0.0.1:4612/fixture")
  await page.evaluate(fixture => { (window as any).fixture = fixture }, { failure, initial })
  await page.addScriptTag({ content: bundle })
  await page.getByRole("button", { name: "Choose" }).click()
  await page.getByRole("button", { name: "Send" }).click()
  await page.waitForFunction(() => Boolean((window as any).route), undefined, { timeout: 5000 })
  const { route, created } = await page.evaluate(() => ({ route: (window as any).route, created: (window as any).created }))
  assert.equal(created, "C:/lab/root")
  const target = new URL(route, page.url()).searchParams
  assert.equal(target.get("workspaceId"), "workspace")
  assert.equal(target.get("conversationId"), draft)
  async function arrive(words = "first task", conversationId = target.get("conversationId")!, ready = true, workspaceId = target.get("workspaceId")!) {
    await page.evaluate(args => (window as any).mount(...args), [workspaceId, conversationId, words, ready])
    await frames(page)
    await frames(page)
    assert.equal(await page.getByRole("textbox").inputValue(), words)
  }
  const state = () => page.evaluate(() => {
    const { contexts, requests, removals, writes, oldReads } = window as any
    return { contexts, requests, removals, writes, oldReads }
  })
  t.after(() => assert.deepEqual(errors, []))
  return { page, arrive, state, send: () => page.getByRole("button", { name: "Send" }).click() }
}

const frames = (page: import("@playwright/test").Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

test("the folder send uses the original checkout once, then the current picker", async t => {
  const { page, arrive, state, send } = await open(t)
  await arrive()
  assert.deepEqual((await state()).contexts, [chosen])
  await page.evaluate(context => (window as any).pick(context), another)
  await page.getByRole("textbox").fill("second message")
  await frames(page)
  await send()
  assert.deepEqual((await state()).contexts, [chosen, another])
  await arrive()
  assert.equal((await state()).requests.length, 2)
})

test("empty then edited draft stays manual and uses the picker", async t => {
  const { page, arrive, state, send } = await open(t)
  await arrive("")
  await page.getByRole("textbox").fill("typed later")
  await frames(page)
  assert.deepEqual((await state()).requests, [])
  await send()
  assert.deepEqual((await state()).contexts, [manual])
})

for (const failure of ["save-context", "save-submit"]) {
  test("a failed " + failure + " preserves the words without an automatic send", async t => {
    const { page, arrive, state, send } = await open(t, failure)
    assert.ok((await state()).writes.length > 0)
    await arrive()
    assert.deepEqual(await page.evaluate(keys => keys.map(k => sessionStorage.getItem(k)), [key, old]), [null, null])
    assert.deepEqual((await state()).requests, [])
    await send()
    assert.deepEqual((await state()).contexts, [manual])
  })
}

test("a failed token removal leaves only a manual send", async t => {
  const { page, arrive, state, send } = await open(t, "remove-submit")
  await arrive()
  assert.deepEqual((await state()).requests, [])
  assert.equal(await page.evaluate(k => sessionStorage.getItem(k), key), null)
  await send()
  assert.deepEqual((await state()).contexts, [manual])
})

test("an editor which finishes later keeps the original checkout for exactly one send", async t => {
  const { page, arrive, state, send } = await open(t, "defer-once")
  await arrive()
  await page.waitForFunction(() => (window as any).contexts.length === 1, undefined, { timeout: 3000 })
  await send()
  assert.deepEqual((await state()).contexts, [chosen, manual])
})

for (const failure of ["twice", "deny", "silent", "read-denied"]) {
  test("refused consumption never replays after another conversation or remount: " + failure, async t => {
    const { page, arrive, state, send } = await open(t, failure)
    await arrive()
    if (failure === "read-denied") await arrive()
    else assert.ok((await state()).removals >= 1)
    await page.evaluate(() => { (window as any).recovered = true })
    await arrive("other draft", "conversation-B")
    await arrive()
    assert.deepEqual((await state()).requests, [])
    await send()
    assert.deepEqual((await state()).contexts, [manual])
    if (failure === "deny") {
      await page.evaluate(() => (window as any).onboard())
      await arrive("new task")
      assert.deepEqual((await state()).contexts, [manual, manual])
    }
  })
}

test("an unreadable legacy checkout cannot affect adoption or a later onboarding send", async t => {
  const { page, arrive, state } = await open(t, "read-old")
  await page.evaluate(({ old, chosen }) => sessionStorage.setItem(old, JSON.stringify({ workspaceId: "workspace", executionContext: chosen })), { old, chosen })
  await arrive()
  await page.evaluate(() => (window as any).onboard())
  await arrive("new task")
  assert.deepEqual((await state()).contexts, [chosen, manual])
  assert.equal((await state()).oldReads, 0)
})

test("bare legacy tokens never auto-send with a missing, foreign or stale checkout", async t => {
  const { page, arrive, state, send } = await open(t)
  for (const workspaceId of [null, "other", "workspace"]) {
    await page.evaluate(({ key, old, chosen, workspaceId }) => {
      sessionStorage.setItem(key, "workspace")
      if (!workspaceId) sessionStorage.removeItem(old)
      else sessionStorage.setItem(old, JSON.stringify({ workspaceId, executionContext: chosen }))
    }, { key, old, chosen, workspaceId })
    await arrive()
    assert.deepEqual((await state()).requests, [])
  }
  await send()
  assert.deepEqual((await state()).contexts, [manual])
})

test("one write binds the exact destination, text, checkout and gate through draft restoration", async t => {
  const { page, arrive, state } = await open(t, "", another)
  const { writes } = await state()
  assert.deepEqual(writes.map(([k]: string[]) => k), [key])
  await arrive("first task", draft, true, "neighbor")
  await arrive("first task", "conversation-B")
  await arrive("")
  await arrive("first task", draft, false)
  assert.deepEqual((await state()).requests, [])
  await page.evaluate(() => (window as any).enable(true))
  await frames(page)
  assert.deepEqual((await state()).requests, [["workspace", draft, "first task"]])
  assert.deepEqual((await state()).contexts, [another])
})

test("a different draft on arrival invalidates the original intent, even if the old text comes back", async t => {
  const { arrive, state } = await open(t)
  await arrive("first task ")
  await arrive()
  assert.deepEqual((await state()).requests, [])
})

test("stale or incomplete adoption data cannot fall back to a normal first task", async t => {
  const { page, arrive, state } = await open(t)
  const raw = await page.evaluate(k => sessionStorage.getItem(k), key)
  assert.ok(raw?.startsWith("{"))
  const token = JSON.parse(raw!)
  for (const patch of [
    { expiresAtMs: 1 }, { conversationId: null }, { executionContext: undefined },
    { executionContext: { ...chosen, workspaceId: "foreign" } },
    { executionContext: { kind: "unknown" } }, { executionContext: { ...chosen, additionalFolderPaths: [null] } },
    { executionContext: { ...chosen, environment: { kind: "new-worktree", branch: "review" } } },
  ]) {
    await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key, value: JSON.stringify({ ...token, ...patch }) })
    await arrive()
    assert.deepEqual((await state()).requests, [], JSON.stringify(patch))
  }
})
