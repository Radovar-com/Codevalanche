import assert from 'node:assert/strict'
import test from 'node:test'
import { mountMotionRegression } from '../_helpers/codevalancheMotionRegression.mts'
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'

test('handoff dialog reviews omitted sources, transfers exactly once, cancels and refuses stale history', async t => {
  const {page,errors} = await mountMotionRegression(t,{
    entry: `
      import React from 'react'
      import {flushSync} from 'react-dom'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheAgentHandoff} from '@/app/studio/_components/CodevalancheAgentHandoff'
      import {createAgentHandoffStudioActions} from '@/app/studio/_components/containers/agentHandoffStudioActions'
      import {registerStudioMixProtection} from '@/app/studio/_components/codevalancheStudioMixProtection'
      window.asked=0
      registerStudioMixProtection(()=>window.unfinished?'Discard edits?':null,()=>{window.asked++;return true})
      const model = (id,driverId)=>({id,label:id,providerStatus:'ready',modelChoice:{harnessId:id,driverId},
        harnessAvailability:[{harnessId:id,executable:true,reason:null}]})
      const options=[model('codex','codex'),model('claude-code','anthropic')]
      const request=window.fetch.bind(window)
      window.fetch=(url,init)=>String(url).includes('/api/codevalanche-desktop/settings')
        ? Promise.resolve(Response.json({ok:true,settings:{}})) : request(url,init)
      window.sent=[];window.drafts=[]
      const actions=createAgentHandoffStudioActions({
        isCurrent:()=>true,readActivity:()=>({isRunning:false}),isRequestActive:()=>false,hasPendingInitialStart:()=>false,
        conversationId:'conversation',sourceLabel:()=>options[0].label,sourceDriver:()=>options[0].modelChoice.driverId,
        buildId:()=> 'draft',now:()=> 'now',marker:(from,to)=>from+' → '+to,readPermission:async()=>{if(window.revoke)flushSync(()=>render(options.slice(0,1)));return {contractId:'test'}},
        select:()=>{},patchExecutionContext:()=>{},submit:async draft=>{window.sent.push(draft.body);return true},
        openInNewThread:async ({body})=>{window.drafts.push(body);return true},
      })
      const root=createRoot(document.getElementById('root'))
      const render=items=>root.render(<CodevalancheAgentHandoff {...actions} workspaceId="test"
        conversationId="conversation" current={options[0]} options={items} isCurrent={()=>true} hasDraft={()=>false} stop={async()=>{}} />)
      render(options)
      window.__ready=true
    `,
    stubsByModule:{
      'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    },
  },{viewport:{width:720,height:800}})
  page.setDefaultTimeout(5000)
  const entries = Array.from({length:400},(_,i)=>({kind:'user',status:'neutral',changedPaths:[],body:'Request '+i+' '+ 'text '.repeat(60)}))
  entries[150]!.body='Original decision '+ 'a'.repeat(500)+' must stay local'
  entries.push({kind:'agent',status:'blocked',changedPaths:[],body:'Final check pending'})
  const executionContext={additionalFolderPaths:['/work/lab'],environment:null}
  await page.route('**/conversations/conversation/handoff',route=>{
    assert.equal(route.request().method(),'GET')
    return route.fulfill({json:{ok:true,source:{entries,executionContext}}})
  })
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  const counts=()=>page.evaluate(()=>[(window as any).sent.length,(window as any).drafts.length])
  const open=async(index:number)=>{
    await button('Hand off to another agent').click()
    await page.getByRole('menuitem',{name:'claude-code'}).nth(index).click()
    await page.getByLabel('Handoff summary').waitFor()
  }
  const exact='Exact handoff message'
  const start='Hand off and start'
  // A new conversation asks about unfinished work before the review window covers the question.
  await page.evaluate(()=>{(window as any).unfinished=true})
  await button('Hand off to another agent').click()
  await page.getByRole('menuitem',{name:'claude-code'}).nth(1).click()
  await page.getByRole('menu').waitFor({state:'detached'})
  assert.equal(await page.evaluate(()=>(window as any).asked),1)
  assert.equal(await page.getByRole('dialog').count(),0)
  await open(0)
  assert.equal(await page.evaluate(()=>(window as any).asked),1,'the same conversation needs no question')
  await page.evaluate(()=>{(window as any).unfinished=false})
  const summary=page.getByLabel('Handoff summary')
  assert(!(await summary.inputValue()).includes('Original decision'))
  assert((await summary.inputValue()).includes('Omitted messages'))
  assert.equal(await button(start).count(),0)
  await button('Sources').click()
  await page.getByRole('searchbox').fill('#401')
  await page.getByText('Agent #401 · 1/1').waitFor()
  assert.equal(await button('Add as confirmed').count(),0)
  await page.getByRole('searchbox').fill('must stay local')
  await button('Add as confirmed').click()
  const confirmed=page.getByLabel('Confirmed decisions and active limits')
  assert.equal(await confirmed.inputValue(),'#151 · '+entries[150]!.body)
  await confirmed.fill('#151 · Keep offline')
  await summary.fill('Verify the final test')
  await button(exact).click()
  const message=page.getByLabel(exact,{exact:true})
  const preview=await message.inputValue()
  assert.match(preview,/^<context-handoff /)
  assert(preview.endsWith('#151 · Keep offline\n\nVerify the final test'))
  assert(!preview.includes('/work/lab'))
  await page.getByText('/work/lab').waitFor()
  assert.deepEqual(await counts(),[0,0])
  if(process.env.HANDOFF_REVIEW_CAPTURE)await page.getByRole('dialog').screenshot({path:process.env.HANDOFF_REVIEW_CAPTURE+'/preview.png'})
  await button('Edit').click()
  assert.equal(await confirmed.inputValue(),'#151 · Keep offline')
  await summary.fill('Check again')
  await button(exact).click()
  const edited=await message.inputValue()
  assert(edited.endsWith('Check again'))
  await button(start).click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>(window as any).sent),[edited])
  await page.setViewportSize({width:360,height:720})
  await open(1)
  assert.equal(await confirmed.inputValue(),'')
  const dialog=page.getByRole('dialog')
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  if(process.env.HANDOFF_REVIEW_CAPTURE)await dialog.screenshot({path:process.env.HANDOFF_REVIEW_CAPTURE+'/summary.png'})
  await summary.fill('Draft only')
  await button(exact).click()
  assert.equal(await message.inputValue(),'codex → claude-code\n\nDraft only')
  await button('Open new thread').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>(window as any).drafts),['codex → claude-code\n\nDraft only'])
  await open(0)
  await button(exact).click()
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await open(0)
  await button(exact).click()
  entries[150]!.body='Changed while reviewing'
  await button(start).click()
  await page.getByRole('alert').waitFor()
  assert.equal(await button(start).count(),0)
  assert.deepEqual(await counts(),[1,1])
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await open(0)
  await button(exact).click()
  await page.evaluate(()=>{(window as any).revoke=true})
  await button(start).click()
  await page.getByRole('alert').waitFor()
  assert.match(await page.getByRole('alert').innerText(),/no longer available/)
  assert.deepEqual(await counts(),[1,1])
  assert.deepEqual(errors,[])
})
