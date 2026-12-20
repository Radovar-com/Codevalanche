import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import {execFileSync} from 'node:child_process'
import {CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,CODEVALANCHE_ICON_STUB,CODEVALANCHE_TEST_REPO_ROOT} from '../_helpers/codevalancheChromiumComponentBundle.mts'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'

const ENTRY=`
import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
import {ChangedFilesCard} from '@/app/studio/_components/CodevalancheStudioChangedFilesCard';
const root=createRoot(document.getElementById('root'));const calls=window.__calls={toggle:[],undo:[],review:[],fetch:[]};
window.fetch=(...args)=>{calls.fetch.push(args);throw Error('Chat stats must not read live state')};
const noop=()=>{};
function diff(path,added,deleted,truncated=false){return {path,status:'modified',beforeLineCount:deleted,afterLineCount:added,lineDelta:added-deleted,previewLines:[],hunks:[{id:'hunk-1',header:'@@ -1 +1 @@',oldStart:1,oldCount:deleted,newStart:1,newCount:added,truncated,lines:[...Array.from({length:added},()=>({type:'add',value:'new'})),...Array.from({length:deleted},()=>({type:'remove',value:'old'}))]}]};}
window.__render=(variant='same')=>{const changedPaths=['src/activity.ts','tests/activity.test.ts'];const changedFileDiffs=[diff(changedPaths[0],variant==='revision'?3:2,1),diff(changedPaths[1],3,1)];if(variant==='partial'){changedPaths.push('docs/missing.md','__mocks__/activity.ts');changedFileDiffs.push(diff('__mocks__/activity.ts',2,1,true))}if(variant==='unknown'){changedFileDiffs.length=0;changedPaths.splice(1)}
flushSync(()=>root.render(<ChangedFilesCard id={variant==='card'?'another-card':'historical-card'} messageId='historical-message' workspaceId='historical-workspace' conversationId={null} runId={variant==='run'?'another-run':'historical-run'} reviewSnapshotId='same-review-id' changedPaths={structuredClone(changedPaths)} changedFiles={[]} changedFileDiffs={structuredClone(changedFileDiffs)} visualDiff={null} collapsed={true} onToggle={id=>calls.toggle.push(id)} onUndo={selection=>calls.undo.push(selection)} onReviewFileDecision={(...args)=>calls.review.push(args)} onReviewHunkDecision={noop} onApplyHunkChoices={noop} onReviewHunkComment={async()=>({status:'committed'})} onReviewHunkCommentEdit={async()=>({status:'committed'})} onReviewHunkCommentDelete={noop} aiReviewDecisions={{}} aiReviewComments={{}}/>));};
window.__render();window.__ready=true;`

async function mount(t:Parameters<typeof mountMotionRegression>[0]){
 const file=path.join(CODEVALANCHE_TEST_REPO_ROOT,'lib/codevalanche/workspace/diff-stats/classifyDiffStatPath.ts')
 const classifier=ts.transpileModule((await fs.readFile(file,'utf8')).replace('../workspaceGeneratedArtifactPolicy.ts','@/lib/codevalanche/workspace/workspaceGeneratedArtifactPolicy.ts'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},fileName:file}).outputText
 return mountMotionRegression(t,{entry:ENTRY,stubsBySpec:{'lucide-react':CODEVALANCHE_ICON_STUB,'next/link':`const React=require('react');module.exports={__esModule:true,default:props=>React.createElement('a',props)};`},stubsByModule:{
  'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>"ltr";',
  'lib/codevalanche/workspace/diff-stats/classifyDiffStatPath':classifier+`;const actual=exports.classifyCodevalancheDiffStatPath;exports.classifyCodevalancheDiffStatPath=(...args)=>{window.__classifications=(window.__classifications||0)+1;return actual(...args)};`,
 }},{viewport:{width:900,height:700},origin:'http://127.0.0.1:3427'})
}

test('chat stats counter is a sibling action and opens historical run categories without toggling, review, Undo, file navigation or fetch',async t=>{
 const {page,errors}=await mount(t)
 const trigger=page.getByRole('button',{name:'Show change breakdown: 5 added, 2 deleted',exact:true})
 await trigger.click();const dialog=page.getByRole('dialog',{name:'Changes in this run',exact:true});await dialog.waitFor()
 assert.equal(await page.locator('button button').count(),0)
 assert.equal(await page.getByRole('button',{name:'2 files changed',exact:true}).getAttribute('aria-expanded'),'false')
 const code=dialog.getByRole('row').filter({has:page.getByRole('rowheader',{name:'Code',exact:true})})
 assert.deepEqual(await code.getByRole('cell').allTextContents(),['2','1'])
 const total=dialog.getByRole('row').filter({has:page.getByRole('rowheader',{name:'Total',exact:true})})
 assert.deepEqual(await total.getByRole('cell').allTextContents(),['5','2'])
 assert.deepEqual(await page.evaluate(()=>(window as any).__calls),{toggle:[],undo:[],review:[],fetch:[]})
 const evidence=path.resolve(CODEVALANCHE_TEST_REPO_ROOT,'..','..','_mandate-sol','activity-diff-stats-evidence','stage5-chat-visual')
 await fs.mkdir(evidence,{recursive:true})
 await page.screenshot({path:path.join(evidence,'chat-run-breakdown-en-light.png'),fullPage:true,animations:'disabled'})
 await fs.writeFile(path.join(evidence,'provenance.json'),JSON.stringify({date:new Date().toISOString(),node:process.version,head:execFileSync('git',['rev-parse','HEAD'],{cwd:CODEVALANCHE_TEST_REPO_ROOT,encoding:'utf8',windowsHide:true}).trim(),origin:'http://127.0.0.1:3427',provenance:'Real ChangedFilesCard, adapter, aggregator, shared popup/Dialog/Tooltip and Tailwind CSS. Actual English Studio copy; test icon/Next Link/browser-localization boundaries. Historical run fixture5added/2deleted. Native and live API access absent. Headless Chromium; no installed EXE or desktop UI check.'},null,2)+'\n')
 await page.keyboard.press('Escape');assert.equal(await trigger.evaluate(element=>element===document.activeElement),true)
 assert.deepEqual(errors,[])
})

test('equivalent cloned transcript data does not classify again; revised evidence and run or card switches withdraw the old popup',async t=>{
 const {page,errors}=await mount(t)
 const count=()=>page.evaluate(()=>(window as any).__classifications)
 assert.equal(await count(),2)
 for(let i=0;i<5;i++)await page.evaluate(()=>(window as any).__render('same'))
 assert.equal(await count(),2,'equivalent cloned arrays from token renders reuse the classified summary')
 await page.getByRole('button',{name:'Show change breakdown: 5 added, 2 deleted',exact:true}).click();await page.getByRole('dialog').waitFor()
 assert.equal(await count(),2,'popup mode changes reuse the same classified snapshot')
 await page.evaluate(()=>(window as any).__render('revision'))
 assert.equal(await page.getByRole('dialog').count(),0,'new evidence under the same review ID immediately withdraws the old popup')
 assert.equal(await count(),4)
 await page.getByRole('button',{name:'Show change breakdown: 6 added, 2 deleted',exact:true}).click();await page.getByRole('dialog').waitFor()
 for(const variant of ['run','card']){
  await page.evaluate(value=>(window as any).__render(value),variant)
  assert.equal(await page.getByRole('dialog').count(),0)
  await page.getByRole('button',{name:'Show change breakdown: 5 added, 2 deleted',exact:true}).click();await page.getByRole('dialog').waitFor()
 }
 assert.deepEqual(await page.evaluate(()=>(window as any).__calls),{toggle:[],undo:[],review:[],fetch:[]})
 assert.deepEqual(errors,[])
})

test('chat unknown files show an information trigger and partial evidence exposes a known subtotal',async t=>{
 const {page,errors}=await mount(t)
 await page.evaluate(()=>(window as any).__render('unknown'))
 await page.getByRole('button',{name:'Show change breakdown. File count: 1',exact:true}).click()
 const unknown=page.getByRole('dialog');await unknown.waitFor()
 const code=unknown.getByRole('row').filter({has:page.getByRole('rowheader',{name:'Code',exact:true})})
 assert.deepEqual(await code.getByRole('cell').allTextContents(),['—','—'])
 assert.equal(await unknown.getByText('Partial breakdown',{exact:true}).isVisible(),true)
 await page.evaluate(()=>(window as any).__render('partial'));assert.equal(await page.getByRole('dialog').count(),0)
 await page.getByRole('button',{name:'Show change breakdown: 7 added, 3 deleted',exact:true}).click()
 const partial=page.getByRole('dialog');await partial.waitFor()
 assert.equal(await partial.getByRole('rowheader',{name:'Known subtotal',exact:true}).count(),1)
 const total=partial.getByRole('row').filter({has:page.getByRole('rowheader',{name:'Total',exact:true})})
 assert.deepEqual(await total.getByRole('cell').allTextContents(),['—','—'],'a historical card has no independent full-source total')
 assert.deepEqual(errors,[])
})
