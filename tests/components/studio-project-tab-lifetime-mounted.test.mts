import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("closing project tabs releases only their own reads and keeps a waiting question through a refused refresh", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/navigation": "const router={push(){}};exports.useRouter=()=>router",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/desktop/notifications/stateNotificationClient": `
        const subs=new Set()
        window.subscriptions=0
        window.notify=()=>{ for(const fn of subs)fn() }
        window.listeners=()=>subs.size
        exports.STATE_SOURCES=['approvals']
        exports.getStateNotificationClient=()=>({healthy:()=>true,reportRead(){},subscribe(source,fn){
          window.subscriptions++;subs.add(fn);return ()=>subs.delete(fn)
        }})`,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[]",
      "app/studio/_components/useCodevalancheRunningWork": "exports.useCodevalancheRunningWork=()=>({items:[]})",
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/AgentActivity": "exports.AgentActivity=()=>null",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null",
      "app/studio/_components/useCodevalancheStudioProjectDecisions": "const rows=new Map();exports.useCodevalancheStudioDecisionsOverviewTasks=()=>rows",
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      import {CodevalancheStudioProjectTabBar} from '@/app/studio/_components/CodevalancheStudioProjectTabBar'
      import {updateCodevalancheStudioProjectTabs} from '@/app/studio/_components/codevalancheStudioProjectTabsStore'
      import {useCodevalancheStudioOwnerApprovals,useCodevalancheStudioWatchOwnerApprovals} from '@/app/studio/_components/useCodevalancheStudioOwnerApprovals'
      import {buildStudioChatComposerDraft,readStoredComposerDraftState,writeStoredComposerDraftState} from '@/app/studio/_components/containers/studioComposerDraftStorage'
      const root=createRoot(document.getElementById('root'))
      const subject={tenantId:'tenant',userId:'user'}
      const projects=Array.from({length:20},(_,i)=>({id:'p'+i,name:'Sample '+i,rootDir:'C:/fixture/'+i,tenantId:'tenant',ownerId:'user',createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'}))
      const tabs=projects.map((p,i)=>({workspaceId:p.id,conversationId:'c'+i,name:p.name}))
      updateCodevalancheStudioProjectTabs(()=>({tabs,closed:[],home:null}))
      writeStoredComposerDraftState(subject,'p19','c19',buildStudioChatComposerDraft({
        body:'private draft',attachments:[],attachmentBatchId:'batch',workspaceRevision:'rev',modelId:'fixture',reasoningEffort:null,mode:'ask'
      }))
      const reads=[], slow=[]
      let refuse=false, hold=true, copies
      const question={requestId:'q',state:'open',question:'Continue?',recommended:0,
        options:[{label:'Yes',consequence:'Continue'},{label:'No',consequence:'Wait'}]}
      window.fetch=async (url,init)=>{
        const parts=String(url).split('/')
        const route=parts.at(-1), id=parts.at(-3)
        if(route==='approvals'||route==='owner-cards'){
          reads.push(id+'/'+route)
          if(hold&&id==='p19')await new Promise(resolve=>slow.push({signal:init.signal,resolve}))
          if(refuse&&id==='p0')return Response.json({ok:false},{status:503})
          return Response.json({ok:true,openActions:[],cards:[],ownerQuestions:id==='p0'?[question]:[]})
        }
        return Response.json({ok:true})
      }
      function Snapshot({shared}){
        useCodevalancheStudioWatchOwnerApprovals(shared)
        copies=useCodevalancheStudioOwnerApprovals()
        return null
      }
      function show(bar,shared=[]){
        flushSync(()=>root.render(<><Snapshot shared={shared}/>{bar&&<CodevalancheStudioProjectTabBar workspaces={projects}
          selectedWorkspaceId="p0" selectedConversationId="c0" selectedConversationTitle="Fixture" sidebarCollapsed={false}
          onNavigateWorkspace={()=>{}} desktopActions={null}/>}</>))
      }
      const label=()=>document.querySelector('[data-testid=project-tab]').getAttribute('aria-label')
      const settle=()=>new Promise(resolve=>setTimeout(resolve,10))
      show(true)
      window.measure=async()=>{
        const initial=reads.length, waiting=label()
        refuse=true
        for(let i=19;i>0;i--){
          const buttons=document.querySelectorAll('[data-testid=project-tab-close]')
          if(buttons.length!==i+1)throw Error('wrong tab count '+buttons.length)
          flushSync(()=>buttons[i].click())
          await settle()
        }
        const closed={extra:reads.length-initial,subscriptions:window.subscriptions,live:window.listeners(),label:label(),
          aborted:slow.filter(item=>item.signal.aborted).length,draft:readStoredComposerDraftState(subject,'p19','c19','rev').body}
        reads.length=0
        window.notify()
        await settle()
        const refresh={reads:reads.slice(),label:label()}
        // A second consumer outlives the bar and reopens the project with a cancelled read.
        show(true,['p0','p19','p19'])
        await settle()
        const reopened=slow.length
        // The old transport completes after the new pair started. It must not clear their owner.
        slow.slice(0,2).forEach(item=>item.resolve())
        await settle()
        const stale=copies.has('p19')
        show(false,['p0','p19'])
        await settle()
        const shared={retained:copies.get('p0')?.coordinator?.ownerQuestions[0]?.requestId??null,stale,live:window.listeners(),aborted:slow.filter(item=>item.signal.aborted).length}
        show(false)
        await settle()
        const released={copies:copies.size,live:window.listeners(),aborted:slow.filter(item=>item.signal.aborted).length}
        reads.length=0
        hold=false
        slow.forEach(item=>item.resolve())
        window.notify()
        document.dispatchEvent(new Event('visibilitychange'))
        await settle()
        const late={reads:reads.length,copies:copies.size}
        root.unmount()
        return {initial,waiting,closed,refresh,reopened,shared,released,late}
      }
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.getByRole("tab", { name: "Sample 0: 1 waiting for you", exact: true }).waitFor({ timeout: 5000 })
  const result = await page.evaluate(() => Reflect.get(window, "measure")())
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(errors, [])
  const waiting = "Sample 0: 1 waiting for you"
  assert.equal(result.initial, 40)
  assert.equal(result.waiting, waiting)
  assert.deepEqual(result.closed, { extra: 0, subscriptions: 1, live: 1, label: waiting, aborted: 2, draft: "private draft" })
  assert.deepEqual(result.refresh, { reads: ["p0/approvals", "p0/owner-cards"], label: waiting })
  assert.equal(result.reopened, 4)
  assert.deepEqual(result.shared, { retained: 'q', stale: false, live: 1, aborted: 2 })
  assert.deepEqual(result.released, { copies: 0, live: 0, aborted: 4 })
  assert.deepEqual(result.late, { reads: 0, copies: 0 })
})
