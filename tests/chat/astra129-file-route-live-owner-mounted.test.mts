import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Mount the real file-selection controller and real run-owner cleanup beneath
// the bootstrap. Only IO and unrelated editor UI/watcher surfaces are replaced.
const fixture = (search = "workspaceId=project-a&conversationId=thread-a") => buildCodevalancheChromiumBundle({
  entry: `
    globalThis.initialSearch=${JSON.stringify(search)};
    import React from 'react';
    import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
    import {createRoot} from 'react-dom/client';
    import {flushSync} from 'react-dom';
    import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
    globalThis.loads=[];globalThis.shellMounts=0;globalThis.ownedStreams=[];globalThis.editorErrors=[];
    globalThis.sessionListeners=new Set();
    globalThis.sessionState={session:{tenantId:'tenant-a',userId:'user-a'},authorized:true,status:'authenticated',sessionGeneration:1,isLoading:false,error:null,errorKind:null};
    globalThis.params=new URLSearchParams(globalThis.initialSearch);
    window.history.replaceState({},'', '/studio?'+globalThis.params);
    const root=createRoot(document.getElementById('root'));
    globalThis.render=()=>flushSync(()=>root.render(<CodevalancheStudioClientBootstrap/>));
    globalThis.navigate=href=>{window.history.pushState({},'',href);globalThis.params=new URLSearchParams(window.location.search);globalThis.render();};
    window.addEventListener('popstate',()=>{globalThis.params=new URLSearchParams(window.location.search);globalThis.render();});
    globalThis.changeSession=update=>flushSync(()=>{globalThis.sessionState={...globalThis.sessionState,...update};for(const listener of globalThis.sessionListeners)listener();});
    globalThis.complete=async(index,workspaceOverride)=>{
      const params=globalThis.loads[index].input.searchParams;
      const workspaceId=workspaceOverride||params.get('workspaceId')||'project-a';const path=params.get('path');
      globalThis.loads[index].resolve({kind:'ready',props:{composerDraftStorageSubject:{tenantId:'tenant-a',userId:'user-a'},workspaces:[{id:workspaceId}],selected:{workspace:{id:workspaceId},selectedConversationId:params.get('conversationId')||'thread-a',conversationSummaries:[{id:'thread-a'}],selectedPath:path,selectedFileContent:path?'export const value=1':null,selectedFileUnsupported:null},missingIdentity:null,initialTab:params.get('tab')||'preview',initialTabRequested:params.has('tab'),projectContext:params.has('project')?{projectId:params.get('project'),specId:null}:null}});
      await new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
    };
    globalThis.render();globalThis.__ready=true;
  `,
  stubsBySpec: {
    "next/navigation": `
      const React=require('react');const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');
      const router={push:href=>globalThis.navigate(href),replace:href=>globalThis.navigate(href),refresh:()=>{},back:()=>window.history.back(),forward:()=>window.history.forward(),prefetch:()=>{}};
      exports.useSearchParams=()=>globalThis.params;
      exports.useRouter=()=>React.useContext(AppRouterContext)||router;
      exports.notFound=()=>null;
    `,
    "next/dynamic": `module.exports=()=>()=>null;`,
  },
  stubsByModule: {
    "app/studio/_components/CodevalancheStudioShell": `
      const React=require('react');
      const {useFileEditorController}=require('@/app/studio/_components/containers/FileEditorContainer');
      const {useStudioRunController}=require('@/app/studio/_components/containers/useStudioRunController');
      function WorkspaceOwner({props}) {
        const selected=props.selected;const workspaceId=selected.workspace.id;const conversationId=selected.selectedConversationId;
        const runs=useStudioRunController({workspaceId,conversationId,conversationKey:workspaceId+':'+conversationId,selectedPath:selected.selectedPath,projectContext:props.projectContext});
        const editor=useFileEditorController({selectedWorkspace:selected.workspace,conversationId,selectedPath:selected.selectedPath,selectedFileContent:selected.selectedFileContent,selectedFileUnsupported:null,setError:error=>{if(error)globalThis.editorErrors.push(error);}});
        React.useEffect(()=>{
          const stream=new AbortController();globalThis.ownedStreams.push(stream);
          runs.activeStudioRunRegistry.register(runs.getActiveRunContext(),{kind:'native_full',controller:stream});
        },[runs.activeStudioRunRegistry]);
        return React.createElement('section',{'data-testid':'shell','data-file':selected.selectedPath||'','data-tab':props.initialTab},
          React.createElement('button',{onClick:()=>{void editor.onSelectPath('src/main.ts');}},'Open main.ts'),
          React.createElement('output',null,JSON.stringify({workspaceId,conversationId,path:selected.selectedPath,tab:props.initialTab})));
      }
      exports.CodevalancheStudioShell=props=>{
        React.useEffect(()=>{globalThis.shellMounts++;},[]);
        // The real Shell keeps AgentChatContainer keyed on workspace identity.
        return React.createElement(WorkspaceOwner,{key:props.selected.workspace.id,props});
      };
    `,
    "app/studio/_components/boot/loadCodevalancheStudioBootstrap": `exports.loadCodevalancheStudioBootstrap=input=>new Promise((resolve,reject)=>globalThis.loads.push({input,resolve,reject}));`,
    "lib/codevalanche/session/useCodevalancheSession": `
      const React=require('react');exports.useCodevalancheSession=()=>React.useSyncExternalStore(listener=>{globalThis.sessionListeners.add(listener);return()=>globalThis.sessionListeners.delete(listener);},()=>globalThis.sessionState,()=>globalThis.sessionState);
    `,
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "components/ui/screen-states": `exports.LoadingState=()=>null;`,
    "components/ui/confirm-dialog": `exports.ConfirmDialog=()=>null;`,
    "app/studio/_components/CodevalancheStudioCodeWorkspace": `exports.CodeWorkspace=()=>null;`,
    "app/studio/_components/containers/useCodevalancheStudioFileWatcher": `exports.useCodevalancheStudioFileWatcher=()=>{};`,
    "app/studio/_components/containers/useCodevalancheStudioSearchReplaceController": `exports.useCodevalancheStudioSearchReplaceController=()=>({});`,
  },
})

async function mount(t: Parameters<typeof openCodevalancheChromiumBundle>[0], search?: string) {
  const mounted = await openCodevalancheChromiumBundle(t, await fixture(search))
  await mounted.page.waitForFunction(() => globalThis.loads.length === 1)
  await mounted.page.evaluate(() => globalThis.complete(0))
  await mounted.page.waitForFunction(() => globalThis.ownedStreams.length === 1)
  return mounted
}

test("Astra129 a real Files click and Back/Forward keep the owned live stream while route props reload", async t => {
  const { page, errors } = await mount(t)
  await page.getByRole("button", { name: "Open main.ts" }).click()
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.match(page.url(), /conversationId=thread-a&path=src%2Fmain.ts&tab=code/)
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  await page.evaluate(() => globalThis.complete(1))
  await page.waitForFunction(() => document.querySelector('[data-file="src/main.ts"][data-tab="code"]') !== null)
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  await page.evaluate(() => window.history.back())
  await page.waitForFunction(() => globalThis.loads.length === 3)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  await page.evaluate(() => globalThis.complete(2))
  await page.waitForFunction(() => document.querySelector('[data-file=""][data-tab="preview"]') !== null)
  await page.evaluate(() => window.history.forward())
  await page.waitForFunction(() => globalThis.loads.length === 4)
  await page.evaluate(() => globalThis.complete(3))
  await page.waitForFunction(() => document.querySelector('[data-file="src/main.ts"][data-tab="code"]') !== null)
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  assert.deepEqual(await page.evaluate(() => globalThis.editorErrors), [])
  assert.deepEqual(errors, [])
})

test("Astra129 a transient auth failure keeps the real run owner but project and account changes abort it", async t => {
  const { page, errors } = await mount(t)
  await page.evaluate(() => globalThis.changeSession({authorized:false,status:'temporarily-unavailable'}))
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.loads.length), 1)
  await page.evaluate(() => globalThis.changeSession({authorized:true,status:'authenticated'}))
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  await page.evaluate(() => globalThis.navigate('/studio?workspaceId=project-b&conversationId=thread-a'))
  await page.waitForFunction(() => globalThis.loads.length === 2)
  // 79794fbac: the shell (and its owner) is held on screen while the other
  // project's props load; the old owner retires when they commit.
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  await page.evaluate(() => globalThis.complete(1))
  await page.waitForFunction(() => globalThis.ownedStreams.length === 2)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), true)
  await page.evaluate(() => globalThis.changeSession({session:{tenantId:'tenant-b',userId:'user-b'},sessionGeneration:2}))
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[1].signal.aborted), true)
  assert.equal(await page.locator('[data-testid="shell"]').count(), 0)
  assert.deepEqual(errors, [])
})

test("Astra129 Files navigation from a project-scoped start reloads dropped context without retiring its owner", async t => {
  const { page, errors } = await mount(t, "workspaceId=project-a&conversationId=thread-a&project=bound-project&spec=bound-spec&projectScoped=1")
  await page.getByRole("button", { name: "Open main.ts" }).click()
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(new URL(page.url()).searchParams.has("project"), false, "the real editor route intentionally carries workspace and conversation")
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  assert.equal(await page.evaluate(() => globalThis.loads[1].input.searchParams.get('path')), "src/main.ts")
  await page.evaluate(() => globalThis.complete(1))
  await page.waitForFunction(() => document.querySelector('[data-file="src/main.ts"][data-tab="code"]') !== null)
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  assert.deepEqual(errors, [])
})

test("Astra129 Back to a restored queryless Studio preserves its owned stream until same-workspace props settle", async t => {
  const { page, errors } = await mount(t, "")
  await page.getByRole("button", { name: "Open main.ts" }).click()
  await page.waitForFunction(() => globalThis.loads.length === 2)
  await page.evaluate(() => globalThis.complete(1))
  await page.waitForFunction(() => document.querySelector('[data-file="src/main.ts"]') !== null)
  await page.evaluate(() => window.history.back())
  await page.waitForFunction(() => globalThis.loads.length === 3)
  assert.equal(new URL(page.url()).search, "")
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  assert.equal(await page.evaluate(() => globalThis.loads[2].input.searchParams.has('workspaceId')), false, "restore remains an API read")
  await page.evaluate(() => globalThis.complete(2))
  await page.waitForFunction(() => document.querySelector('[data-file=""]') !== null)
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  assert.deepEqual(errors, [])
})

test("Astra129 a queryless restoration that resolves another project retires the old real owner on props commit", async t => {
  const { page, errors } = await mount(t, "")
  await page.getByRole("button", { name: "Open main.ts" }).click()
  await page.waitForFunction(() => globalThis.loads.length === 2)
  await page.evaluate(() => globalThis.complete(1))
  await page.waitForFunction(() => document.querySelector('[data-file="src/main.ts"]') !== null)
  await page.evaluate(() => window.history.back())
  await page.waitForFunction(() => globalThis.loads.length === 3)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), false)
  await page.evaluate(() => globalThis.complete(2, 'project-b'))
  await page.waitForFunction(() => globalThis.ownedStreams.length === 2)
  assert.equal(await page.evaluate(() => globalThis.ownedStreams[0].signal.aborted), true)
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  assert.match(await page.locator('output').innerText(), /project-b/)
  assert.deepEqual(errors, [])
})
