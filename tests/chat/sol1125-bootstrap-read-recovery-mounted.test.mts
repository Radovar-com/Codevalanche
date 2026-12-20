import assert from 'node:assert/strict'
import test from 'node:test'
import {buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle,CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,CODEVALANCHE_ICON_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'
const fixture=async(mode='transient',search='workspaceId=new-project&conversationId=new-chat')=>buildCodevalancheChromiumBundle({entry:`
import React from'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import{CodevalancheStudioClientBootstrap}from'@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
window.fixture={mode:${JSON.stringify(mode)},reads:[],replacements:[],session:{session:{tenantId:'tenant',userId:'user'},authorized:true,sessionGeneration:1,isLoading:false},listeners:new Set(),params:new URLSearchParams(${JSON.stringify(search)}),releases:[]};const f=window.fixture;
const workspace=id=>({id,name:id==='new-project'?'Fresh project':'Earlier project',slug:id,rootDir:'/fixture/'+id,templateId:'general_code_project',brief:''});const response=body=>Response.json(body);
window.fetch=async(url,init)=>{f.reads.push({url,method:init?.method??'GET',signal:init?.signal});const count=f.reads.filter(r=>r.url===url).length;if(f.mode==='denied')return Response.json({ok:false,error:'private_internal_diagnostic'},{status:401});if(f.mode==='permanent')return Response.json({ok:false,error:'private_internal_diagnostic'},{status:503});if(url==='/api/codevalanche/workspaces'){if(f.mode==='transient'&&count===1)return Response.json({ok:false,error:'native_busy'},{status:503});return response({ok:true,workspaces:f.mode==='lagging'&&count===1?[workspace('old-project')]:[workspace('old-project'),workspace('new-project')]})}if(url.startsWith('/api/codevalanche-desktop/session-recovery')){if(f.mode==='restart'&&count===1)return Response.json({ok:false,error:'native_busy'},{status:503});return response({ok:true,configured:true,plan:{session:{project:{workspaceId:'new-project'},conversationId:'new-chat'}}})}const u=new URL(url,location.origin),wid=u.pathname.split('/')[4];if(f.mode==='deferred'&&wid==='old-project')return new Promise(resolve=>f.releases.push(()=>resolve(response({ok:true,workspace:workspace(wid),conversations:[],slice:{conversationReport:{entries:[],promptPresets:[]},agentLoopHistory:[]}}))));if(u.pathname.endsWith('/conversations'))return response({ok:true,conversations:[{id:wid==='new-project'?'new-chat':'old-chat',archived:false}]});if(f.mode==='malformed'&&u.pathname.endsWith('/conversation'))return response({ok:true,slice:{}});if(u.pathname.endsWith('/conversation'))return response({ok:true,slice:{conversationReport:{entries:[],promptPresets:[],entryTotal:0},agentLoopHistory:[]}});return response({ok:true,workspace:workspace(wid),studioModelPreference:null})};const root=createRoot(document.getElementById('root'));f.render=()=>flushSync(()=>root.render(<CodevalancheStudioClientBootstrap parallelReads/>));f.route=search=>{f.params=new URLSearchParams(search);f.render()};f.changeSession=()=>flushSync(()=>{f.session={...f.session,session:{tenantId:'other',userId:'other'},sessionGeneration:2};f.listeners.forEach(fn=>fn())});f.updateAuth=patch=>flushSync(()=>{f.session={...f.session,...patch};f.listeners.forEach(fn=>fn())});f.render();window.__ready=true;`,stubsBySpec:{'next/navigation':`const React=require('react');const{AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');const router={push:()=>{},replace:href=>window.fixture.replacements.push(href),refresh:()=>{},back:()=>{},forward:()=>{},prefetch:()=>{}};exports.useRouter=()=>React.useContext(AppRouterContext)||router;exports.useSearchParams=()=>window.fixture.params;exports.notFound=()=>null;`},stubsByModule:{'app/studio/_components/CodevalancheStudioShell':`const React=require('react');exports.CodevalancheStudioShell=props=>React.createElement('output',{'data-testid':'selection'},props.missingIdentity?'Missing requested selection':props.selected?props.selected.workspace.name+':'+props.selected.selectedConversationId:'Empty');`,'lib/codevalanche/session/useCodevalancheSession':`const React=require('react');exports.useCodevalancheSession=()=>React.useSyncExternalStore(fn=>{window.fixture.listeners.add(fn);return()=>window.fixture.listeners.delete(fn)},()=>window.fixture.session,()=>window.fixture.session);`,'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,'app/studio/_components/boot/CodevalancheStudioBootGate':`const release=()=>{};exports.useCodevalancheStudioBootHold=()=>release;`}})
for(const mode of ['transient','lagging','restart'])test(`actual bootstrap GET recovery keeps the new project/chat without mutation or old fallback: ${mode}`,async t=>{const{page,errors}=await openCodevalancheChromiumBundle(t,await fixture(mode,mode==='restart'?'':'workspaceId=new-project&conversationId=new-chat'));await page.getByTestId('selection').filter({hasText:'Fresh project:new-chat'}).waitFor({timeout:3500});assert.deepEqual(await page.evaluate(()=>(window as any).fixture.replacements),[]);const reads=await page.evaluate(()=>(window as any).fixture.reads.map((r:any)=>({url:r.url,method:r.method})));assert.ok(reads.every((r:any)=>r.method==='GET'));assert.equal(reads.some((r:any)=>r.url.includes('/old-project/')),false);assert.deepEqual(errors,[])})
test('authorization denial is finite and friendly without exposing diagnostic codes or reopening instructions',async t=>{const{page,errors}=await openCodevalancheChromiumBundle(t,await fixture('denied'));await page.getByRole('alert').waitFor();assert.equal(await page.evaluate(()=>(window as any).fixture.reads.filter((r:any)=>r.url==='/api/codevalanche/workspaces').length),1);const text=await page.getByRole('alert').innerText();assert.doesNotMatch(text,/CV-|private_internal|new-project|reopen/i);assert.match(text,/access|sign-in/i);assert.deepEqual(errors,[])})
test('a late or aborted old project read cannot replace a newly selected project',async t=>{const{page,errors}=await openCodevalancheChromiumBundle(t,await fixture('deferred','workspaceId=old-project&conversationId=old-chat'));await page.waitForFunction(()=>(window as any).fixture.releases.length>0);await page.evaluate(()=>(window as any).fixture.route('workspaceId=new-project&conversationId=new-chat'));await page.getByTestId('selection').filter({hasText:'Fresh project:new-chat'}).waitFor();await page.evaluate(()=>(window as any).fixture.releases.forEach((release:any)=>release()));assert.match(await page.getByTestId('selection').innerText(),/Fresh project:new-chat/);assert.equal(await page.evaluate(()=>(window as any).fixture.reads.filter((r:any)=>r.url.includes('/old-project')).every((r:any)=>r.signal.aborted)),true);assert.deepEqual(errors,[])})
import {recoverStudioRead,StudioReadFailure,readStudioJson} from '../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts'
test('read recovery has a finite deadline even when its transport ignores cancellation',async()=>{let count=0;const start=Date.now();await assert.rejects(recoverStudioRead(async()=>{count++;return await new Promise(()=>{})},{budgetMs:25}),error=>error instanceof StudioReadFailure&&error.status===408);assert.equal(count,1);assert.ok(Date.now()-start<1000)})
test('abort during backoff cancels the next read and every attempt stays bounded',async()=>{let count=0;const controller=new AbortController();await assert.rejects(recoverStudioRead(async()=>{count++;throw new StudioReadFailure(503,'native_busy')},{signal:controller.signal,onRetry:()=>controller.abort()}),{name:'AbortError'});assert.equal(count,1);let failures=0;await assert.rejects(recoverStudioRead(async()=>{failures++;throw new StudioReadFailure(503,'native_busy')}),error=>error instanceof StudioReadFailure);assert.equal(failures,3)})
test('the JSON recovery reader refuses mutation methods before any transport call',async()=>{let calls=0;await assert.rejects(readStudioJson('/api/mutation',{method:'POST'} as never,async()=>{calls++;return Response.json({ok:true})}),error=>error instanceof StudioReadFailure&&error.status===405);assert.equal(calls,0)})

test('exhausted reads offer one manual retry of the same route and malformed data is not guessed',async t=>{const{page,errors}=await openCodevalancheChromiumBundle(t,await fixture('permanent'));await page.getByRole('alert').waitFor({timeout:30000});/* 26 Nov 2026: twenty-one tries over the same ~18.5 s, about one a second after the first three (was seven, 1.1.72.12; five, ui-1145) */assert.equal(await page.evaluate(()=>(window as any).fixture.reads.filter((r:any)=>r.url==='/api/codevalanche/workspaces').length),21);assert.doesNotMatch(await page.getByRole('alert').innerText(),/CV-|private_internal|reopen/i);assert.equal(await page.locator('button:disabled').count(),0);await page.evaluate(()=>(window as any).fixture.mode='none');await page.getByRole('button',{name:'Try again',exact:true}).click();await page.getByTestId('selection').filter({hasText:'Fresh project:new-chat'}).waitFor();assert.deepEqual(await page.evaluate(()=>(window as any).fixture.replacements),[]);assert.deepEqual(errors,[])})
test('a genuine auth refusal waits for the existing session restore before reading the same route again',async t=>{const{page,errors}=await openCodevalancheChromiumBundle(t,await fixture('denied'));await page.getByRole('alert').waitFor();await page.evaluate(()=>(window as any).fixture.updateAuth({authorized:false,isLoading:true}));assert.equal(await page.getByRole('alert').count(),0);assert.equal(await page.evaluate(()=>(window as any).fixture.reads.filter((r:any)=>r.url==='/api/codevalanche/workspaces').length),1);await page.evaluate(()=>{(window as any).fixture.mode='none';(window as any).fixture.updateAuth({authorized:true,isLoading:false})});await page.getByTestId('selection').filter({hasText:'Fresh project:new-chat'}).waitFor();assert.deepEqual(await page.evaluate(()=>(window as any).fixture.replacements),[]);assert.deepEqual(errors,[])})
test('malformed successful payloads show a finite read error without retrying or selecting another project',async t=>{const{page,errors}=await openCodevalancheChromiumBundle(t,await fixture('malformed'));await page.getByRole('alert').waitFor();assert.equal(await page.evaluate(()=>(window as any).fixture.reads.filter((r:any)=>r.url==='/api/codevalanche/workspaces').length),1);assert.equal(await page.getByTestId('selection').count(),0);assert.doesNotMatch(await page.getByRole('alert').innerText(),/CV-|reopen|new-project/i);assert.deepEqual(await page.evaluate(()=>(window as any).fixture.replacements),[]);assert.deepEqual(errors,[])})
import {loadCodevalancheStudioBootstrap} from '../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts'
test('deleted explicit identities remain missing at their requested route instead of redirecting into saved old work',async()=>{for(const scenario of ['workspace','manifest','conversation']){const reads:string[]=[];const searchParams=new URLSearchParams('workspaceId=missing-project&conversationId=missing-chat');const fetcher=async(url:string)=>{reads.push(url);if(url==='/api/codevalanche/workspaces')return Response.json({ok:true,workspaces:scenario==='workspace'?[]:[{id:'missing-project'}]});if(scenario==='manifest'&&url.endsWith('/missing-project'))return Response.json({ok:false},{status:404});if(url.includes('/conversations?'))return Response.json({ok:true,conversations:[]});return Response.json({ok:true,workspace:{id:'missing-project',rootDir:'/fixture',templateId:'general_code_project'},studioModelPreference:null})};const result=await loadCodevalancheStudioBootstrap({searchParams,subject:{tenantId:'t',userId:'u'},fetcher});assert.equal(result.kind,'ready');if(result.kind==='ready'){assert.equal(result.props.selected,null);assert.deepEqual(result.props.missingIdentity,scenario==='conversation'?{kind:'conversation',id:'missing-chat'}:{kind:'workspace',id:'missing-project'})}assert.equal(searchParams.toString(),'workspaceId=missing-project&conversationId=missing-chat');assert.equal(reads.some(url=>url.includes('session-recovery')),false)}})
import fs from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
async function shellFilesSeam() {
  const file = 'app/studio/_components/CodevalancheStudioShell.tsx'
  const tree = ts.createSourceFile(file, await fs.readFile(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const shell = tree.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'CodevalancheStudioShell')
  assert.ok(shell?.body)
  const wanted = [
    '[filesRevision, setFilesRevision]', 'filesRetryAfterFailureRef', '[resolvedFiles, setResolvedFiles]',
    'filesRequestRef', 'filesRequest', '[resolvedPanels, setResolvedPanels]',
    'panelsRequest', 'serverSelected', 'filesLoading',
  ]
  const selected = shell.body.statements.filter(node => ts.isVariableStatement(node)
    ? node.declarationList.declarations.some(declaration => wanted.includes(declaration.name.getText(tree)))
    : ts.isExpressionStatement(node) && node.expression.getText(tree).startsWith('useEffect(')
      && /subscribeCodevalancheStudioWorkspaceFilesChanged|filesRetryAfterFailureRef/u.test(node.expression.getText(tree)))
  assert.equal(selected.length, 12)

  return ts.transpileModule(`
    const {useEffect,useMemo,useRef,useState}=require('react');
    const {buildStudioWorkspaceFilesRequest,buildStudioWorkspacePanelsRequest,projectStudioWorkspaceFilesSelection}
      = require('@/app/studio/_components/containers/studioWorkspaceFilesRequest');
    const {subscribeCodevalancheStudioWorkspaceFilesChanged}=require('@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent');
    const {useStudioWorkspaceFilesRead}=require('@/app/studio/_components/useStudioWorkspaceResourceReads');
    const panelsRevision=undefined,panelsScope=undefined,filesAgentCopyConversation=null;
    const recordError=message=>{
      if(typeof message==='function'){window.currentFileError=message(window.currentFileError??null);return}
      window.currentFileError=message;
      window.fileErrors.push(message);
    };
    exports.useShellFiles=(initialSelected,setError=recordError)=>{
      ${selected.map(node => node.getText(tree)).join('\n')}
      useStudioWorkspaceFilesRead({
        filesRequest,resolvedFiles,filesRetryAfterFailureRef,setResolvedFiles,setError,getFetch:()=>fetch
      });
      return {selected:serverSelected,filesLoading};
    };
  `, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText
}
test('the actual Shell files read recovers and keeps the tree during an offline refresh', async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { 'shell-files-seam': await shellFilesSeam() },
    entry: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { useShellFiles } from 'shell-files-seam'
      import { dispatchCodevalancheStudioWorkspaceFilesChanged } from '@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent'

      window.fileErrors = []
      window.fileRequests = []
      window.refreshFiles = () => dispatchCodevalancheStudioWorkspaceFilesChanged('files-project')
      window.fetch = async (url, init) => {
        window.fileRequests.push({ url, method: init?.method ?? 'GET' })
        const attempt = window.fileRequests.length
        if (attempt === 1) return Response.json({ ok: false, error: 'native_busy' }, { status: 503 })
        if (!navigator.onLine) throw new TypeError('Failed to fetch')
        if (attempt === 4) await new Promise(resolve => { window.finishFilesRead = resolve })
        return Response.json({ ok: true, details: {
          tree: [{ path: attempt < 4 ? 'README.md' : 'updated.md', kind: 'file' }],
          treeTruncated: false, selectedPath: null, selectedFileContent: null, selectedFileUnsupported: null
        } })
      }

      const selected = {
        workspace: { id: 'files-project' },
        filesRequestUrl: '/api/codevalanche/workspaces/files-project/studio-files',
        tree: [], selectedPath: null, selectedPathRequested: false
      }
      function Fixture() {
        const view = useShellFiles(selected)
        return <output>{view.filesLoading ? 'Reading' : view.selected.tree.map(row => row.path).join(',')}</output>
      }
      createRoot(document.getElementById('root')).render(<Fixture />)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.getByText('README.md', { exact: true }).waitFor({ timeout: 3000 })
  assert.equal(await page.evaluate(() => (window as any).fileRequests.length), 2)
  assert.deepEqual(await page.evaluate(() => (window as any).fileErrors), [])

  await page.context().setOffline(true)
  await page.evaluate(() => (window as any).refreshFiles())
  await page.waitForFunction(() => (window as any).currentFileError?.key === 'studio.files.loadProjectFilesFailed')
  assert.equal(await page.locator('output').innerText(), 'README.md')
  assert.equal(await page.evaluate(() => (window as any).fileRequests.length), 3)

  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.waitForFunction(() => typeof (window as any).finishFilesRead === 'function')
  assert.equal(await page.locator('output').innerText(), 'README.md')
  assert.equal(await page.evaluate(() => (window as any).currentFileError.key), 'studio.files.loadProjectFilesFailed')

  await page.evaluate(() => (window as any).finishFilesRead())
  await page.getByText('updated.md', { exact: true }).waitFor()
  const requests = await page.evaluate(() => (window as any).fileRequests)
  assert.deepEqual(requests, Array.from({ length: 4 }, () => ({
    url: '/api/codevalanche/workspaces/files-project/studio-files', method: 'GET',
  })))
  assert.equal(await page.evaluate(() => (window as any).currentFileError), null)
  assert.deepEqual(errors, [])
})
const snapshotFilesUrl = '/api/codevalanche/workspaces/files-project/studio-files'
const snapshotFilesCases = [
  { status: 400, code: 'snapshot_id_invalid', message: 'The saved copy selected for comparison is invalid.', attempts: 1 },
  { status: 500, code: 'snapshot_record_invalid', message: 'The saved copy of the project could not be read.', attempts: 3 },
]
const snapshotFixtureDiagnostic = 'fixture-local-diagnostic-that-must-stay-hidden'

type SnapshotFilesFixtureAnswer =
  | { kind: 'refusal'; status: number; code: string }
  | { kind: 'success'; path: string }

declare global {
  interface Window {
    snapshotFilesBanner: {
      requests: { url: string; method: string; cache: string }[]
      refresh: (answer: SnapshotFilesFixtureAnswer) => void
      showUnrelatedError: () => void
    }
  }
}

async function snapshotFilesBannerFixture() {
  return buildCodevalancheChromiumBundle({
    stubsBySpec: {
      'shell-files-seam': await shellFilesSeam(),
      'next/dynamic': 'module.exports=()=>()=>null;',
    },
    stubsByModule: {
      'lib/localization/codevalancheStudioLocalization': CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      'components/ui/icons': CODEVALANCHE_ICON_STUB,
      'app/studio/_components/CodevalancheStudioConversationHeaderView': 'exports.CodevalancheStudioConversationHeaderView=()=>null;',
      'app/studio/_components/agentHandoffHeaderSlot': 'exports.AgentHandoffHeaderSlot=()=>null;',
      'app/studio/_components/CodevalancheStudioPaneConversationPicker': 'exports.CodevalancheStudioPaneConversationPicker=()=>null;',
      'app/studio/_components/CodevalancheConversationOptionsMenu': 'exports.CodevalancheConversationOptionsMenu=()=>null;',
      'app/studio/_components/StudioProjectContextIndicator': 'exports.StudioProjectContextIndicator=()=>null;',
    },
    entry: `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { useShellFiles } from 'shell-files-seam'
      import { CodevalancheStudioShellChatBanners } from '@/app/studio/_components/CodevalancheStudioShellChatHeader'
      import { dispatchCodevalancheStudioWorkspaceFilesChanged } from '@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent'
      import { createCodevalancheStudioMessage } from '@/lib/localization/codevalancheStudioLocalization'

      const filesRequestUrl = ${JSON.stringify(snapshotFilesUrl)}
      const diagnostic = ${JSON.stringify(snapshotFixtureDiagnostic)}
      const selected = { workspace: { id: 'files-project' }, filesRequestUrl, tree: [], selectedPathRequested: false }
      const requests = []
      let answer = { kind: 'refusal', status: 400, code: 'snapshot_id_invalid' }
      window.fetch = async (url, init) => {
        requests.push({ url, method: init?.method, cache: init?.cache })
        if (url !== filesRequestUrl || init?.method !== 'GET') throw new Error('Unexpected fixture request')
        if (answer.kind === 'refusal') {
          return Response.json({ ok: false, code: answer.code, error: diagnostic }, { status: answer.status })
        }
        return Response.json({ ok: true, details: { tree: [{ path: answer.path, kind: 'file' }] } })
      }

      function Fixture() {
        const [error, setError] = useState(null)
        const {selected: projection} = useShellFiles(selected, setError)
        window.snapshotFilesBanner = {
          requests,
          refresh(next) {
            answer = next
            dispatchCodevalancheStudioWorkspaceFilesChanged('files-project')
          },
          showUnrelatedError() {
            setError(createCodevalancheStudioMessage('studio.start.couldNotStartTask'))
          },
        }
        return <>
          <CodevalancheStudioShellChatBanners error={error}
            workspaceDurability={null} latestWorkspaceSnapshotId={null} isRestoringSnapshot={false}
            onRestoreLatestSnapshot={() => {}} />
          <output data-testid="files-tree">{projection.tree.map(row => row.path).join(',')}</output>
        </>
      }
      createRoot(document.getElementById('root')).render(<Fixture />)
      window.__ready = true
    `,
  })
}

test('the Files comparison banner localizes structured refusals and only clears its own error after recovery', async t => {
  const {page, errors} = await openCodevalancheChromiumBundle(t, await snapshotFilesBannerFixture())
  const banner = page.getByRole('alert')
  let reads = 0

  for (const [index, refusal] of snapshotFilesCases.entries()) {
    if (index > 0) {
      await page.evaluate(({ status, code }) => window.snapshotFilesBanner.refresh({ kind: 'refusal', status, code }), refusal)
    }
    await banner.getByText(refusal.message, { exact: true }).waitFor()
    assert.equal(await banner.innerText(), refusal.message)
    assert.equal(await page.getByText(snapshotFixtureDiagnostic, { exact: false }).count(), 0)
    reads += refusal.attempts
    assert.equal(await page.evaluate(() => window.snapshotFilesBanner.requests.length), reads)

    const path = `recovered-${index}.md`
    await page.evaluate(path => window.snapshotFilesBanner.refresh({ kind: 'success', path }), path)
    await page.getByText(path, { exact: true }).waitFor()
    await banner.waitFor({ state: 'detached' })
    reads++
  }

  await page.evaluate(() => window.snapshotFilesBanner.showUnrelatedError())
  const unrelated = 'Could not start the task. Try again.'
  await banner.getByText(unrelated, { exact: true }).waitFor()
  await page.evaluate(() => window.snapshotFilesBanner.refresh({ kind: 'success', path: 'still-usable.md' }))
  await page.getByText('still-usable.md', { exact: true }).waitFor()
  assert.equal(await banner.innerText(), unrelated)
  reads++

  assert.deepEqual(await page.evaluate(() => window.snapshotFilesBanner.requests),
    Array.from({ length: reads }, () => ({ url: snapshotFilesUrl, method: 'GET', cache: 'no-store' })))
  assert.deepEqual(errors, [])
})

test('sidebar model labels never expose stored qualified IDs when the catalog has no row',async t=>{const script=await buildCodevalancheChromiumBundle({entry:`import{codevalancheConversationModelLabel}from'@/app/studio/_components/codevalancheStudioSidebarCardData';window.labels={codex:codevalancheConversationModelLabel('codex:gpt-6.1-sol'),unknown:codevalancheConversationModelLabel('codex:private-model-identifier'),claude:codevalancheConversationModelLabel('claude:claude-opus-5-5')};window.__ready=true;`,stubsByModule:{'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}});const{page,errors}=await openCodevalancheChromiumBundle(t,script);const labels=await page.evaluate(()=>(window as any).labels);assert.doesNotMatch(labels.codex,/codex:|gpt-6\.1-sol/);assert.equal(labels.unknown,'Model unavailable');assert.equal(labels.claude,'Claude Opus 5.5');assert.deepEqual(errors,[])})
test('Activity displays a human project label for an app-managed folder without hiding external names',async()=>{const file='app/studio/_components/CodevalancheStudioPinnedActivitySummary.tsx',source=await fs.readFile(file,'utf8'),ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);const helper=ast.statements.find((node:any)=>ts.isFunctionDeclaration(node)&&node.name?.text==='workspaceFolderName');assert.ok(helper);const code=ts.transpileModule(helper.getText(ast),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;const label=new Function('studioT',code+';return workspaceFolderName;')(()=> 'Project');assert.equal(label('C:\\managed\\cws_5f7887d0-e590-4438-aee5-f42a0cf729e2'),'Project');assert.equal(label('C:\\work\\Example'),'Example')})
test('an unread Files pane renders the existing failure and Retry instead of zero files',async t=>{const script=await buildCodevalancheChromiumBundle({entry:`import React from'react';import{createRoot}from'react-dom/client';import{CodevalancheStudioPaneContent}from'@/app/studio/_components/CodevalancheStudioPaneContent';window.retries=0;createRoot(document.getElementById('root')).render(<CodevalancheStudioPaneContent kind='files' name='Files' filesLoading={false} filesUnavailable onRetryFiles={()=>window.retries++} fileEditorController={{state:{openCodeFileTabs:[]}}} selectedWorkspaceId='fixture' workspaceName='Fixture' workspaceRoot='/fixture' tree={[]} selectedPath={null}/>);window.__ready=true;`,stubsBySpec:{'next/dynamic':`module.exports=()=>()=>null;`},stubsByModule:{'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,'app/studio/_components/containers/FileEditorContainer':`exports.FileEditorContainer=()=>require('react').createElement('p',null,'0 files');`,'app/studio/_components/CodevalancheStudioGitChangesPanel':`exports.CodevalancheStudioGitChangesPanel=()=>null;`,'app/studio/_components/CodevalancheStudioArtifactsPane':`exports.CodevalancheStudioArtifactsPane=()=>null;`}});const{page,errors}=await openCodevalancheChromiumBundle(t,script);await page.getByRole('alert').waitFor();assert.doesNotMatch(await page.locator('body').innerText(),/0 files|no files|reopen|CV-/i);await page.getByRole('button',{name:'Try again',exact:true}).click();assert.equal(await page.evaluate(()=>(window as any).retries),1);assert.deepEqual(errors,[])})
