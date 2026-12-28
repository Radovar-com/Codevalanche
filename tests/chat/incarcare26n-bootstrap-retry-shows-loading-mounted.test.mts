/**
 * 26 Nov 2026 (owner, 1.1.75.1): starting the app showed "retrying" over
 * "Loading..." in raw type for about twenty seconds while the project read was
 * refused by a backend still settling. A retry is still loading: the window
 * shows the boot mark and one quiet "Loading" line, never the word "retrying",
 * and the project still arrives without a click once the read answers.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle,CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'

const fixture=()=>buildCodevalancheChromiumBundle({entry:`
import React from'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import{CodevalancheStudioClientBootstrap}from'@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
window.fixture={open:false,reads:[],replacements:[],session:{session:{tenantId:'tenant',userId:'user'},authorized:true,sessionGeneration:1,isLoading:false},listeners:new Set(),params:new URLSearchParams('workspaceId=new-project&conversationId=new-chat')};const f=window.fixture;
const workspace=id=>({id,name:'Fresh project',slug:id,rootDir:'/fixture/'+id,templateId:'general_code_project',brief:''});const response=body=>Response.json(body);
window.fetch=async(url,init)=>{f.reads.push({url,method:init?.method??'GET'});if(url==='/api/codevalanche/workspaces'){if(!f.open)return Response.json({ok:false,error:'native_route_unavailable',reason:'state_changed'},{status:503});return response({ok:true,workspaces:[workspace('new-project')]})}const u=new URL(url,location.origin),wid=u.pathname.split('/')[4];if(u.pathname.endsWith('/conversations'))return response({ok:true,conversations:[{id:'new-chat',title:'Chat',archived:false}]});if(u.pathname.endsWith('/conversation'))return response({ok:true,slice:{selectedConversationId:u.searchParams.get('conversationId'),selectedConversationArchived:false,conversationReport:{workspaceId:wid,entries:[],promptPresets:[],entryTotal:0},agentLoopHistory:[]}});return response({ok:true,workspace:workspace(wid),studioModelPreference:null})};
const root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<CodevalancheStudioClientBootstrap parallelReads/>));window.__ready=true;`,
stubsBySpec:{'next/navigation':`const React=require('react');const{AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');const router={push:()=>{},replace:href=>window.fixture.replacements.push(href),refresh:()=>{},back:()=>{},forward:()=>{},prefetch:()=>{}};exports.useRouter=()=>React.useContext(AppRouterContext)||router;exports.useSearchParams=()=>window.fixture.params;exports.notFound=()=>null;`},
stubsByModule:{'app/studio/_components/CodevalancheStudioShell':`const React=require('react');exports.CodevalancheStudioShell=props=>React.createElement('output',{'data-testid':'selection'},props.selected?props.selected.workspace.name+':'+props.selected.selectedConversationId:'Empty');`,'lib/codevalanche/session/useCodevalancheSession':`const React=require('react');exports.useCodevalancheSession=()=>React.useSyncExternalStore(fn=>{window.fixture.listeners.add(fn);return()=>window.fixture.listeners.delete(fn)},()=>window.fixture.session,()=>window.fixture.session);`,'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,'app/studio/_components/boot/CodevalancheStudioBootGate':`const release=()=>{};exports.useCodevalancheStudioBootHold=()=>release;`}})

test('a refused first read keeps the loading picture, never the word retrying, and the project still arrives',async t=>{
  const{page,errors}=await openCodevalancheChromiumBundle(t,await fixture())
  // At least one refusal answered and a retry is waiting.
  await page.waitForFunction(()=>(window as any).fixture.reads.filter((r:any)=>r.url==='/api/codevalanche/workspaces').length>=2)
  const loading=page.getByTestId('codevalanche-studio-boot-loading')
  await loading.waitFor()
  assert.equal(await loading.getAttribute('data-codevalanche-boot-loading'),'window')
  assert.equal(await loading.getAttribute('role'),'status')
  assert.equal(await loading.locator('.codevalanche-boot-gate__mark').count(),1)
  assert.match(await loading.innerText(),/Loading/)
  assert.doesNotMatch(await page.locator('#root').innerText(),/retrying/i)
  assert.equal(await page.getByRole('alert').count(),0)
  await page.evaluate(()=>{(window as any).fixture.open=true})
  await page.getByTestId('selection').filter({hasText:'Fresh project:new-chat'}).waitFor({timeout:20000})
  assert.equal(await page.getByTestId('codevalanche-studio-boot-loading').count(),0)
  assert.ok((await page.evaluate(()=>(window as any).fixture.reads)).every((r:any)=>r.method==='GET'))
  assert.deepEqual(errors,[])
})
