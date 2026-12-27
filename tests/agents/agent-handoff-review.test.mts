import { textKeys } from "../helpers/localizedTexts.mts"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildAgentHandoffSummary, createAgentHandoffController, type AgentHandoffEntry } from '../../app/studio/_components/agentHandoff.ts'
import { buildAgentHandoffMarkerLine } from '../../app/studio/_components/agentHandoffMarker.ts'
import { createAgentHandoffStudioActions } from '../../app/studio/_components/containers/agentHandoffStudioActions.ts'
import { CODEVALANCHE_STUDIO_MESSAGES_EN as en } from '../helpers/localizedTexts.mts'

const t = (key: keyof typeof en) => String(en[key])
const entry = (kind: string, body: string, status = 'neutral', changedPaths: string[] = []): AgentHandoffEntry => ({kind, body, status, changedPaths})
const target = {id:'other', label:'Target', modelChoice:{driverId:'anthropic'}} as any

test('long handoff keeps a middle correction, latest evidence tail, blockers, and reports missing or shortened sources', () => {
  const entries = Array.from({length:400}, (_,i) => entry('user', i === 199 ? 'Correction 199 — keep export offline' : 'Request '+i+' '+ '🟠'.repeat(850)))
  entries.push(entry('agent','Never call this a pass','blocked',['src/old.ts','../private']))
  entries.push(entry('agent','Log '+ '🟠'.repeat(5000) +' failed test at the end','warning'))
  const summary = buildAgentHandoffSummary(entries,t)
  console.log(JSON.stringify({units:summary.length,middle:summary.includes('Correction 199'),tail:summary.includes('failed test at the end'),blockerCopies:summary.split('Never call this a pass').length-1}))
  for (const text of ['Request 0 ', 'Request 399 ', 'Correction 199', 'failed test at the end', 'src/old.ts', 'Warning', 'Latest evidence', 'Omitted messages', 'Shortened messages']) assert.ok(summary.includes(text), text)
  assert.equal(summary.split('Never call this a pass').length,2)
  assert(!summary.includes('private'))
  assert(summary.isWellFormed())
  assert(summary.length < 15000)
})

test('handoff separates confirmed by the person from agent claims and never echoes a tagged transfer as a new request', () => {
  const marker = buildAgentHandoffMarkerLine({fromLabel:'A',toLabel:'B',fromDriver:null,toDriver:null,text:'A → B'})
  const entries = [entry('user','Obsolete instruction'),entry('agent','Already done','success',['old.ts']),
    entry('user',marker+'\n\nApproved exception #1'),entry('user','Keep the exception'),entry('agent','Check pending','blocked')]
  const summary = buildAgentHandoffSummary(entries,t)
  assert(!summary.includes('context-handoff'))
  assert(!summary.includes('Obsolete instruction'))
  assert(!summary.includes('Already done'))
  assert(summary.includes('old.ts'))
  assert(summary.includes('Previous handoff'))
  assert(summary.includes('Keep the exception'))
  assert.equal(summary.split('Approved exception #1').length,2)
  assert.equal(summary.split('Check pending').length,2)
  assert(summary.includes('Blocked'))
})

test('only the exact reviewed message can be submitted or opened, including after permission checks', async () => {
  for (const newThread of [true,false]) for (const changed of [true,false]) {
    const sent:string[] = [], opened:string[] = []
    let label = 'A'
    const actions = createAgentHandoffStudioActions({
      isCurrent:()=>true,readActivity:()=>({isRunning:false} as any),isRequestActive:()=>false,hasPendingInitialStart:()=>false,
      conversationId:'conversation',sourceLabel:()=>label,buildId:()=> 'draft',now:()=> 'now',marker:(from,to)=>from+' → '+to,
      readPermission:async()=>({contractId:'test'} as any), select:()=>{assert.equal(changed,false)},patchExecutionContext:()=>{},
      submit:async draft=>{sent.push(draft.body);return true},
      openInNewThread:async ({body})=>{opened.push(body);return true},
    })
    const controller = createAgentHandoffController({
      isCurrent:()=>true,isBusy:actions.isBusy,hasUnsaved:()=>false,stop:async()=>{},wait:async()=>{},
      readSource:async()=>({entries:[entry('user','Task')],executionContext:null}),
      start:async (launch,validate)=>(newThread?actions.startInNewThread:actions.start)(launch,async()=>{await validate();if(changed)label='Other'}),
    })
    const prepared=await controller.prepare(target)
    const expected=actions.preview(target,'  Edited  ',newThread)
    assert.equal(expected.includes('<context-handoff'), !newThread)
    assert(expected.endsWith('\n\nEdited'))
    assert.equal(sent.length+opened.length,0)
    assert.equal(await controller.confirm(prepared,'  Edited  ',expected),!changed)
    assert.equal(await controller.confirm(prepared,'  Edited  ',expected),false)
    assert.deepEqual(sent,changed||newThread?[]:[expected])
    assert.deepEqual(opened,changed||!newThread?[]:[expected])
  }
})

test('one very long request keeps both ends and identifies exactly which categories were reduced', () => {
  const summary=buildAgentHandoffSummary([entry('user','Start '+ '🟠'.repeat(6500)+' final limit','neutral',['../outside','a.txt']),entry('activity','activity')],t)
  assert(summary.includes('Start ') && summary.includes(' final limit'))
  assert(summary.startsWith('Omitted messages · 1\nShortened messages · 1\nExcluded paths · 1'))
  assert(!summary.includes('outside'))
  assert(summary.isWellFormed())
})

test('no permission, no exact preview or a revoked destination never changes model or starts a run', async () => {
  for (const reason of ['permission','unreviewed','revoked']) {
    let current=true
    const actions=createAgentHandoffStudioActions({
      isCurrent:()=>current,readActivity:()=>({isRunning:false} as any),isRequestActive:()=>false,hasPendingInitialStart:()=>false,
      conversationId:'conversation',sourceLabel:()=> 'A',buildId:()=> 'draft',now:()=> 'now',marker:(from,to)=>from+' → '+to,
      readPermission:async()=>reason==='permission'?null:({contractId:'test'} as any),
      select:()=>assert.fail('no selection'),patchExecutionContext:()=>assert.fail('no execution context'),
      submit:async()=>assert.fail('no send'),
    })
    const summary='First\r\nLast'
    const reviewedBody=actions.preview(target,summary,false)
    assert(reviewedBody.endsWith('First\nLast'))
    assert.equal(await actions.start({target,summary,executionContext:null,reviewedBody:reason==='unreviewed'?undefined:reviewedBody},
      async()=>{if(reason==='revoked')current=false}),false)
  }
})

test('all 18 registered Studio bundles carry the full review vocabulary', async () => {
  const HANDOFF_REVIEW_KEYS=textKeys('studio.handoff.')
  const { listCodevalancheLocaleBundles }=await import('../../lib/localization/codevalancheLocaleBundleRegistry.ts')
  const bundles=await listCodevalancheLocaleBundles()
  assert.ok(bundles.length>=18)
  for(const {locale,messages} of bundles) for(const key of HANDOFF_REVIEW_KEYS) {
    const value=messages[key]
    assert(typeof value==='string' && value.trim() && value!==key,locale+' '+key)
  }
})

test('a prior transfer and later requests share the same 12,008-unit allowance', () => {
  const marker=buildAgentHandoffMarkerLine({fromLabel:'A',toLabel:'B',fromDriver:null,toDriver:null,text:'A → B'})
  const rows=[entry('user',marker+'\n\n'+'F'.repeat(2400)),...Array.from({length:10},()=>entry('user','Z'.repeat(1100)))]
  const summary=buildAgentHandoffSummary(rows,t)
  assert((summary.match(/[FZ]/g)?.length ?? 0)<=12008)
  assert(summary.includes('Shortened messages'))
})
