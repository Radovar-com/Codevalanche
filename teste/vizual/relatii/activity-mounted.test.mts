import assert from 'node:assert/strict'
import { boundaries } from '../../../tools/design-review/git-review-boundaries.mjs'
import { mounted, focused } from './mounted.mts'
import sheet from './activity.json' with {type:'json'}
const branch='feature/north-european-settlements-reconciliation-and-transaction-reporting'
const entry=`
import React from 'react';import {createRoot} from 'react-dom/client';
import {CodevalancheStudioActivityGitSection as Git} from '@/app/studio/_components/CodevalancheStudioActivityGitSection';
import {CodevalancheStudioActivitySnapshotProvider as Snapshot} from '@/app/studio/_components/codevalancheStudioActivitySnapshot';
const git={initialized:true,repositoryRoot:'C:/fixture',headSha:'a'.repeat(40),currentBranch:${JSON.stringify(branch)},detached:false,defaultBranch:'main',
upstream:'origin/main',ahead:0,behind:0,staged:0,unstaged:1,untracked:0,conflicted:0,dirty:true,remotes:['origin'],branches:[]};
const shared={workspaceId:'fixture',workspaceKey:'fixture',requestNumber:1,freshness:'fresh',reason:null,refresh:async()=>{},snapshot:{
status:'ready',workspaceId:'fixture',generatedAt:'2026-10-20T00:00:00Z',git,activity:{},counts:{changedFileCount:1,completeness:'exact'},pullRequest:{available:false}}};
window.fetch=async()=>new Response(JSON.stringify({settings:{effective:{}}}),{headers:{'content-type':'application/json'}});
createRoot(document.getElementById('root')).render(<main data-studio-viewport><Snapshot value={shared}><Git workspaceId="fixture"/></Snapshot></main>);window.__ready=true;`
mounted(sheet,entry,async page=>{
  await page.getByRole('button',{name:'Git branch'}).waitFor()
},async page=>{
  const branchButton=page.getByRole('button',{name:'Git branch'})
  const text=branchButton.getByText(branch,{exact:true})
  const measured=await text.evaluate(el=>{
    const box=el.parentElement!,s=getComputedStyle(box)
    return {client:box.clientWidth,scroll:box.scrollWidth,mode:s.textOverflow,overflow:s.overflowX}
  })
  if(page.viewportSize()!.width===390) assert.ok(measured.scroll>measured.client,JSON.stringify(measured))
  if(measured.scroll>measured.client) assert.deepEqual([measured.mode,measured.overflow],['ellipsis','hidden'],JSON.stringify(measured))
  await page.keyboard.press('Tab');await focused(branchButton)
  await page.keyboard.press('Tab')
  const commit=page.getByRole('button',{name:'Commit',exact:true});await focused(commit)
  await page.keyboard.press('Enter');await focused(page.getByRole('textbox',{name:'Commit message'}))
  await page.keyboard.press('Escape');await focused(commit)
}, {...boundaries,'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";'})
