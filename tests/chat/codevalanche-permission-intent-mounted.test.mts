import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserBundle } from "../components/onboardingBrowserFixture.mts"

test("permission selection is synchronous for retained sends and survives draft adoption", async t => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close())
  const page = await browser.newPage()
  await page.clock.install()
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message))
  await page.goto("about:blank")
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildCodevalancheChromiumBundle({
    entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {useAgentChatNativePermissionPreference} from '@/app/studio/_components/containers/useAgentChatNativePermissionState';
      const ask={contractId:'codex',value:':read-only',native:{permissions:':read-only'}};
      const full={contractId:'codex',value:':danger-full-access',native:{permissions:':danger-full-access'}};
      const catalog={harnessId:'codex',providerSupported:true,profiles:[ask,full].map(p=>({id:p.value,description:null,allowed:true}))};
      let saved,owner,finalized,writeFailure,reportedRun='previous-run'; const writes=[];
      window.fetch=(url,options)=>new Promise((resolve,reject)=>{
        const signal=options.signal;
        signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});
        writes.push({url,mode:JSON.parse(options.body).permissionMode,resolve});
      });
      function Harness(){
        const [conversationId,setConversationId]=React.useState('draft-new');
        const [selections,setSelections]=React.useState({modelAuthorityIdentity:'account',permissions:{codex:ask},conversationIds:{codex:'draft-new'}});
        owner=useAgentChatNativePermissionPreference({input:{selectedWorkspace:{id:'ws',rootDir:'C:/fixture'},composerDraftStorageSubject:{tenantId:'t',userId:'u'},conversationId,conversation:null},
          selectedHarnessId:'codex',nativePermissionEntryPoint:'project',modelAuthorityIdentity:'account',readReportedRunId:()=>reportedRun,discovery:{nativePermissionsByHarness:selections.permissions,nativePermissionCatalog:catalog,
          setNativePermissionSelections:setSelections,permissionDiscovery:{status:'ready',isPolicyCurrent:()=>true,vocabulary:null}}});
        const submit=()=>owner.readNativePermissionForSubmit ? owner.readNativePermissionForSubmit() : owner.nativePermission;
        const capturedOwner=owner; if(!saved)saved=()=>capturedOwner.readNativePermissionForSubmit ? capturedOwner.readNativePermissionForSubmit() : capturedOwner.nativePermission;
        window.__permission={pickAndSend:()=>{owner.handleSelectNativePermission(full);return saved()},read:()=>submit(),
          prepare:()=>{finalized=undefined;writeFailure=undefined;void owner.finalizeNativePermissionForSubmit('accepted',true)
            .then(value=>{finalized=value}).catch(error=>{writeFailure=error.code})},
          suppresses:runId=>owner.shouldSuppressNativePermissionReport?.(runId)??false,
          writes:()=>writes.map(({url,mode})=>({url,mode})),settle:index=>writes[index].resolve(new Response('{}',{status:200})),
          finalized:()=>finalized,writeFailure:()=>writeFailure,
          adopt:()=>{owner.adoptNativePermissionSelectionsForConversation('draft-new','accepted');setConversationId('accepted')},pickAsk:()=>owner.handleSelectNativePermission(ask),
          pickUnavailable:()=>{owner.handleSelectNativePermission({contractId:'codex',value:':removed',native:{permissions:':removed'}});return submit()}};
        return <output>{owner.nativePermission?.value}</output>;
      }createRoot(document.getElementById('root')).render(<Harness/>);`,
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/desktop/codevalancheDesktopRuntimeInventoryClient": "module.exports={};",
      "lib/ui/codevalancheStudioBackgroundReads": "module.exports={};",
      "app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness": "module.exports={};",
      "app/studio/_components/containers/useAgentChatNativePermissionCatalog": "module.exports={};",
    },
  }) })
  await page.waitForSelector("output")
  const first = await page.evaluate(() => (window as any).__permission.pickAndSend())
  assert.equal(first?.value, ":danger-full-access", "same-event retained send must observe the picker intent before React commits")
  await page.evaluate(() => (window as any).__permission.prepare())
  await page.waitForFunction(() => (window as any).__permission.writes().length === 1)
  await page.evaluate(() => (window as any).__permission.pickAsk())
  await page.evaluate(() => (window as any).__permission.settle(0))
  await page.waitForFunction(() => (window as any).__permission.writes().length === 2)
  await page.evaluate(() => (window as any).__permission.settle(1))
  await page.waitForFunction(() => (window as any).__permission.finalized()?.value === ":read-only")
  assert.equal(await page.evaluate(() => (window as any).__permission.suppresses('previous-run')), true,
    'the prior run report cannot overwrite the newly admitted intent during native startup')
  assert.equal(await page.evaluate(() => (window as any).__permission.suppresses('new-run')), false)
  assert.deepEqual(await page.evaluate(() => (window as any).__permission.writes().map((write: any) => write.mode)), [":danger-full-access", ":read-only"],
    "a pick while new-conversation persistence waits is reconciled before native admission")
  await page.evaluate(() => (window as any).__permission.pickAndSend())
  await page.evaluate(() => (window as any).__permission.adopt())
  await page.waitForFunction(() => document.querySelector("output")?.textContent === ":danger-full-access")
  assert.equal((await page.evaluate(() => (window as any).__permission.read()))?.value, ":danger-full-access")
  await page.evaluate(() => (window as any).__permission.prepare())
  await page.waitForFunction(() => (window as any).__permission.writes().length === 3)
  await page.clock.fastForward(35_000)
  assert.equal(await page.evaluate(() => (window as any).__permission.writeFailure()), "native_request_timeout")
  assert.equal(await page.evaluate(() => (window as any).__permission.finalized()), undefined)
  assert.equal(await page.evaluate(() => (window as any).__permission.pickUnavailable()), null,
    "an invalidated explicit choice cannot silently dispatch the previous mode")
  assert.deepEqual(errors, [])
})

test("deferred native slash preparation uses the latest same-conversation callback and cannot cross navigation", async t => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close())
  const page = await browser.newPage(); const errors: string[] = []; page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await onboardingBrowserBundle(`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {useCodevalancheStudioComposerSubmitActions} from '@/app/studio/_components/useCodevalancheStudioComposerSubmitActions';
    const model={id:'codex:fixture',modelChoice:{driverId:'codex',connectionId:'account',modelId:'fixture',harnessId:'codex'}};
    const noop=()=>{};const sent=[];let release;
    function Harness(){
      const[mode,setMode]=React.useState(':read-only'),[conversationId,setConversation]=React.useState('draft-new');
      const form=React.useRef(null),text=React.useRef(null),empty=React.useRef(null),owner=React.useRef({id:'fixture'});
      const actions=useCodevalancheStudioComposerSubmitActions({input:{selectedWorkspace:{id:'workspace'},conversationId,selectedChatModel:model,selectedChatModelId:model.id,
        agentPrompt:'/native',chatInputRef:text,onChangeAgentPrompt:noop,onStopAgentRun:noop,onRunAgentLoop:event=>{event.preventDefault();sent.push({mode,conversationId})}},
        composerKeymap:{},composerDensityScale:1,composerFormRef:form,fileInputRef:empty,folderInputRef:empty,voiceFinishRef:empty,voiceModeOwnerRef:owner,
        composerTriggerMenu:null,dismissComposerTriggerMenu:noop,focusComposerAt:noop,executeSlashCommand:noop,selectComposerWorkspace:noop,
        invokeTypedSlashCommand:(_value,ready)=>{release=ready;return true},slashCommandOptions:[],slashCommandActiveIndex:0,slashCommandMenuOpen:false,
        slashCommandMenuRef:empty,setSlashCommandActiveIndex:noop,setSlashCommandTrigger:noop,isNewConversationDraft:true,isVoiceRecording:false,
        canSubmitPrompt:true,canQueuePrompt:false,canSubmitComposerPrompt:()=>true,composerReadOnlyReason:null,composerReferenceBlockingNotice:null,
        composerAttachmentAffordance:{disabledReason:null},hasUploadingAttachments:false,fastModeAvailability:{available:false,bindingKey:null},fastModeBindingKey:null,
        fastModeEnabled:false,handleAdoptFolder:noop,handleCreateContextWorkspace:noop,selectDraftConversationWorkspace:noop,pendingFolderPath:null,setPendingFolderPath:noop,
        composerExecutionContext:{kind:'workspace'},setEnvironmentSelection:noop,previewAttachment:null,closeAttachmentPreview:noop,adjustAttachmentPreviewZoom:noop});
      window.__deferredPermission={full:()=>setMode(':danger-full-access'),navigate:()=>setConversation('other'),release:()=>release(),read:()=>sent};
      return <form ref={form} onSubmit={actions.handleComposerFormSubmit}><textarea ref={text} defaultValue='/native'/><button type='submit'>Send</button><output>{mode+' '+conversationId}</output></form>;
    }createRoot(document.getElementById('root')).render(<Harness/>);
  `, {
    './useCodevalancheStudioComposerEditorLayout': 'exports.useCodevalancheStudioComposerEditorLayout=()=>{}',
    './useCodevalancheChatAttachmentPreview': 'exports.useCodevalancheChatAttachmentPreviewLifecycle=()=>{}',
    './CodevalancheComposerVoiceRecorder': 'exports.finishCodevalancheVoiceRecordingThenSubmit=()=>{throw Error("unexpected voice operation")}',
  }) })
  await page.getByRole('button', { name: 'Send' }).click()
  await page.evaluate(() => (window as any).__deferredPermission.full())
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes(':danger-full-access'))
  await page.evaluate(() => (window as any).__deferredPermission.release())
  assert.deepEqual(await page.evaluate(() => (window as any).__deferredPermission.read()), [{ mode: ':danger-full-access', conversationId: 'draft-new' }])
  await page.getByRole('button', { name: 'Send' }).click()
  await page.evaluate(() => (window as any).__deferredPermission.navigate())
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.endsWith('other'))
  await page.evaluate(() => (window as any).__deferredPermission.release())
  assert.equal((await page.evaluate(() => (window as any).__deferredPermission.read())).length, 1)
  assert.deepEqual(errors, [])
})
