import assert from 'node:assert/strict';import test from 'node:test';import path from 'node:path';import{createRequire}from'node:module';import{pathToFileURL}from'node:url';
import { codevalancheTranscriptTurnRenderKey as renderKey } from '../../app/studio/_components/transcript/transcriptTurnRenderKey.ts'
const repo=process.cwd(),require=createRequire(path.join(repo,'package.json'));
const{build}=require('esbuild'),{chromium}=require('@playwright/test');
const{CODEVALANCHE_ENGLISH_TEXTS:messages}=await import(pathToFileURL(path.join(repo,'lib/localization/codevalancheEnglishTexts.ts')).href);
test('real row adapter retains Undo confirmation across canonical acknowledgement',async t=>{
 const bundle=await build({absWorkingDir:repo,stdin:{resolveDir:repo,loader:'tsx',contents:`import React from 'react';import{createRoot}from'react-dom/client';import{CodevalancheStudioTranscriptTurnRows}from'./app/studio/_components/transcript/CodevalancheStudioTranscriptTurnRows.tsx';import{projectCodevalancheStudioConversationReadModel}from'./app/studio/_components/containers/codevalancheStudioConversationProjection.ts';
 const local={id:'local-answer',role:'assistant',title:'Agent',body:'Done',createdAt:'2026-11-06T10:00:00.000Z',modelId:'codex:gpt-6-sol',runId:'run-one',status:'complete'};
 const server={id:'server-answer',kind:'agent',title:'Agent',body:'Done',createdAt:'2026-11-06T10:00:00.000Z',relatedId:'run-one',status:'success',changedPaths:[],changedFiles:[],changedFileDiffs:[],attachments:[]};
 function App(){const[phase,setPhase]=React.useState('local');window.hydrate=setPhase;const projected=projectCodevalancheStudioConversationReadModel({localEntries:phase==='canonical'?[]:[local],serverEntries:phase==='local'?[]:[server]});return <CodevalancheStudioTranscriptTurnRows turns={projected.turns} input={{selectedWorkspace:{id:'w'},agentLoopHistory:[],desktopAgentRunHistory:[],collapsedChangedFilesByMessageId:{},pendingPromptAttachments:[]}} studioTranslator={{formattingLocale:'en',t:key=>key}} chatTranscriptSurfaceId='main' handleQuoteSelection={()=>{}} openAttachmentPreview={()=>{}} transcriptOriginLabelByEntryId={new Map()} transcriptOriginPresentation={{dividers:new Map()}}/>}
 createRoot(document.getElementById('root')).render(<App/>);`},define:{'process.env':'{}'},bundle: true, charset: "utf8",write:false,format:'iife',jsx:'automatic',plugins:[{name:'fixture-boundaries',setup(b){
 b.onResolve({filter:/CodevalancheStudioChatTimeline$/},()=>({path:'row-adapter',namespace:'fixture'}));
 b.onResolve({filter:/codevalancheStudioLocalization/},()=>({path:'localization',namespace:'fixture'}));
 b.onLoad({filter:/.*/,namespace:'fixture'},a=>a.path==='row-adapter'?{resolveDir:repo,loader:'tsx',contents:`import React from 'react';import{CodevalancheStudioAgentTurnJournalRow}from'./app/studio/_components/CodevalancheStudioAgentTurnJournalRow.tsx';export function ChatMessage(props){return <CodevalancheStudioAgentTurnJournalRow workspaceId='w' runId={props.visualProofRunId}/>}`}:{contents:`const messages=${JSON.stringify(messages)};export const translateCodevalancheStudio=(key,values={})=>{let text=messages[key]??key;if(typeof text==='object')text=text[new Intl.PluralRules('en').select(Number(values.count??0))]??text.other;return String(text).replace(/\\{(\\w+)\\}/g,(_,name)=>String(values[name]??'{'+name+'}'))};export const readCodevalancheStudioFormattingLocale=()=>'en';export const formatCodevalancheStudioNumber=value=>new Intl.NumberFormat('en').format(value);export const formatCodevalancheStudioDateTime=value=>new Intl.DateTimeFormat("en",{dateStyle:"medium",timeStyle:"short"}).format(new Date(value));export const useCodevalancheStudioLocalization=()=>({translator:{formattingLocale:'en'},t:translateCodevalancheStudio});`});
 }}]});
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('http://127.0.0.1/fixture',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));
 await page.route('**/agent-turns?*',r=>r.fulfill({json:{ok:true,turn:{id:'run-one',status:'complete',createdAtMs:1,updatedAtMs:2,changes:[1,2,3,4].map(i=>({path:'file-'+i+'.txt',kind:'modified'}))}}}));
 await page.goto('http://127.0.0.1/fixture');await page.addScriptTag({content:bundle.outputFiles[0].text});
 await page.getByRole('button',{name:'Undo this turn’s changes'}).waitFor(); // The fixture holds every language: its loading is not timed.
 await page.getByRole('button',{name:'Undo this turn’s changes'}).click({timeout:1500});const confirm=page.getByTestId('codevalanche-changed-files-undo-confirm');await confirm.waitFor();
 await page.evaluate(()=>window.hydrate('merged'));await confirm.waitFor({timeout:1500});
 await page.evaluate(()=>window.hydrate('canonical'));await confirm.waitFor({timeout:1500});
 await confirm.press('Escape');assert.equal(await confirm.count(),0);assert.deepEqual(errors,[]);
});

test('render identity keeps separate users, action cards and steered answer pieces', () => {
 const local = { id: 'local', role: 'assistant' as const, runId: 'run-one' }
 assert.equal(renderKey(local), renderKey({ ...local, id: 'canonical' }))
 assert.equal(renderKey(local), renderKey({ ...local, steerSegment: { index: 0 } }))
 assert.notEqual(renderKey(local), renderKey({ ...local, steerSegment: { index: 1 } }))
 assert.notEqual(renderKey(local), renderKey({ ...local, runId: 'run-two' }))
 const user = { ...local, role: 'user' as const }
 assert.notEqual(renderKey(user), renderKey({ ...user, id: 'another-user' }))
 const action = { ...local, serverEntry: { projectsAction: { type: 'action' } } }
 assert.notEqual(renderKey(action), renderKey({ ...action, id: 'another-action' }))
 assert.notEqual(renderKey(action), renderKey(local))
 assert.notEqual(renderKey({ ...local, runId: null }), renderKey({ ...local, id: 'other', runId: null }))
})
