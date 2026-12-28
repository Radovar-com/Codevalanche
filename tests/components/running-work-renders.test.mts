import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("changed stream frames update only the affected agent and visible project facts", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({})" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/session/codevalancheSessionStore": `
        exports.subscribeToCodevalancheSession=exports.subscribeToCodevalancheSessionScope=()=>()=>{}
        exports.getCodevalancheSessionSnapshot=()=>({authorized:true,sessionGeneration:1,session:{tenantId:'t',userId:'u'}})
        window.codevalancheDesktop={enabled:true}`,
      "lib/agent/codevalancheAgentProtocolStreamClient": `
        exports.observeCodevalancheAgentRunningWorkStream=({onFrame})=>{window.frame=onFrame;return new Promise(()=>{})}`,
      "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>window.coordinator",
      "app/studio/_components/codevalancheStudioProjectsNavigation": "exports.useCodevalancheStudioProjectsNavigation=()=>null",
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[]",
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/useCodevalancheStudioOwnerApprovals": "exports.useCodevalancheStudioOwnerApprovals=exports.useCodevalancheStudioOwnerApprovalCounts=()=>new Map()",
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      import {useCodevalancheProjectsAgentLive} from '@/app/studio/_components/useCodevalancheProjectsAgentLive'
      import {useCodevalancheStudioProjectStatuses} from '@/app/studio/_components/CodevalancheStudioProjectTabBar'
      import {readCurrentRunningWorkSnapshot} from '@/app/studio/_components/useCodevalancheRunningWork'
      const root=createRoot(document.getElementById('root'))
      const projects=[{id:'p',name:'P'}]
      let cards=0,bars=0,seq=0
      function Agent({id}){
        const agent=useCodevalancheProjectsAgentLive(id)
        cards++
        return <span id={id}>{agent.icon+' '+agent.now}</span>
      }
      function Bar(){
        const status=useCodevalancheStudioProjectStatuses(projects)('p')
        bars++
        return <strong>{status.waiting}</strong>
      }
      function mount(n){
        const threads=Array.from({length:n},(_,i)=>({conversationId:'c'+i,title:'Agent '+i}))
        window.coordinator={workspaceId:'p',overview:{tasks:[],threads}}
        flushSync(()=>root.render(<><Bar/>{threads.map(({conversationId:id})=><Agent key={id} id={id}/>)}</>))
        return threads.map(({conversationId},i)=>({runId:'r'+i,conversationId,workspaceId:'p',status:'running',liveness:'live',currentStepTitle:'Start',lastSeq:1,
          origin:'conversation',automationId:null,summary:'',workspaceRoot:null,workspaceRootRef:null,engineLabel:null,startedAt:null,elapsedMs:null,lastEventAgeMs:null,
          rescuedByWorkerLease:false,needsAttention:null,attentionId:null,currentActivity:null,activeChildCount:0,childCount:0,cancelRequested:false,lastTs:'2026-11-01T00:00:00.000Z'}))
      }
      window.measure=n=>{
        const rows=mount(n)
        const send=frame=>flushSync(()=>window.frame({...frame,seq:++seq,epoch:'e',serverNowMs:seq}))
        send({kind:'snapshot',rows})
        cards=bars=0
        for(let i=0;i<20;i++)send({kind:'delta',changed:[{...rows[0],lastSeq:i+2,elapsedMs:i}],deleted:[]})
        const ticks=[cards,bars]
        const last=readCurrentRunningWorkSnapshot().items[0].lastSeq
        cards=bars=0
        send({kind:'delta',changed:[{...rows[0],currentStepTitle:'Review',needsAttention:'approval',attentionId:'a'}],deleted:[]})
        const change=[cards,bars]
        const text=document.querySelector('#c0').textContent
        const waiting=document.querySelector('strong').textContent
        send({kind:'delta',changed:[{...rows[0],workspaceId:'other',runId:'other',currentStepTitle:'Wrong'}],deleted:['r0']})
        return {n,ticks,last,change,text,waiting,removed:document.querySelector('#c0').textContent}
      }
      mount(1)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.waitForFunction(() => !!Reflect.get(window, "frame"), undefined, { timeout: 5000 })
  const stats = await page.evaluate(() => [1, 5, 20].map(n => Reflect.get(window, "measure")(n)))
  t.diagnostic(JSON.stringify(stats))
  assert.deepEqual(errors, [])
  for (const result of stats) {
    assert.equal(result.last, 21)
    assert.deepEqual(result.ticks, [0, 0])
    assert.deepEqual(result.change, [1, 1])
    assert.equal(result.text, "waiting Review")
    assert.equal(result.waiting, "1")
    assert.equal(result.removed, "idle null")
  }
})
