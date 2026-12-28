import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioProjectTabStatuses, indexCodevalancheStudioTabUnread } from "../../app/studio/_components/codevalancheStudioProjectTabsModel.ts"

test("task tabs refuse unscoped and foreign runs while projects retain their own question count", () => {
  const tab = { workspaceId: "tasks", conversationId: "tasks", kind: "task" as const, name: "Example" }
  const unread = indexCodevalancheStudioTabUnread([{ workspaceId: "other", conversationId: "tasks" }])
  const question = { workspaceId: "tasks", conversationId: null, liveness: "live", needsAttention: "approval" }
  const activity = buildCodevalancheStudioProjectTabStatuses({ unread, running: [
    question, question, { ...question, workspaceId: "other", conversationId: "tasks" },
    { ...question, workspaceId: " tasks", conversationId: "tasks", needsAttention: null },
  ] })
  assert.deepEqual(activity.projects.get("tasks"), { waiting: 1, working: true, errors: 0 })
  assert.equal(activity.projects.get("other")?.waiting, 1)
  assert.deepEqual(activity.taskStatusOf(tab), { waiting: 0, working: false, errors: 0 })
  const live = buildCodevalancheStudioProjectTabStatuses({ unread, running: [{ ...question, conversationId: "tasks" }] })
  assert.equal(live.taskStatusOf(tab).waiting, 1)
  assert.equal(buildCodevalancheStudioProjectTabStatuses({ unread, running: [] }).taskStatusOf(tab).waiting, 0)
})

test("task tabs reuse unchanged activity and only redraw controls whose visible state changed", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/navigation": "const router={push:href=>window.route=href};exports.useRouter=()=>router",
    },
    stubsByModule: {
      "components/ui/icons/index": CODEVALANCHE_ICON_STUB.replace("React.createElement", '(name === "MessageSquare" && window.icons++, React.createElement)'),
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>window.unread",
      "app/studio/_components/useCodevalancheRunningWork": `
        const projections = new WeakMap()
        exports.useCodevalancheRunningWork = ({fields}) => {
          if (!fields) return {items:window.running}
          if (!projections.has(window.running)) projections.set(window.running,window.running.map(row =>
            Object.fromEntries(fields.map(key => [key, row[key]]))))
          return {items:projections.get(window.running)}
        }`,
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
      "app/studio/_components/AgentActivity": "exports.AgentActivity=({running})=>{window.childrenSeen=running[0]?.activeChildCount;return null}",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null",
      "app/studio/_components/useCodevalancheStudioProjectDecisions": "const rows=new Map();exports.useCodevalancheStudioDecisionsOverviewTasks=()=>rows",
      "app/studio/_components/useCodevalancheStudioOwnerApprovals": "const rows=new Map();exports.useCodevalancheStudioWatchOwnerApprovals=()=>{};exports.useCodevalancheStudioOwnerApprovals=exports.useCodevalancheStudioOwnerApprovalCounts=()=>rows",
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      import {CodevalancheStudioProjectTabBar} from '@/app/studio/_components/CodevalancheStudioProjectTabBar'
      import {updateCodevalancheStudioProjectTabs} from '@/app/studio/_components/codevalancheStudioProjectTabsStore'
      import {closeCodevalancheStudioHomeBoard} from '@/app/studio/_components/codevalancheStudioHomeBoardsStore'
      import {buildStudioChatComposerDraft, readStoredComposerDraftState, writeStoredComposerDraftState} from '@/app/studio/_components/containers/studioComposerDraftStorage'
      window.fetch=async()=>Response.json({ok:false},{status:403})
      const root=createRoot(document.getElementById('root'))
      const subject={tenantId:'tenant',userId:'user'}
      const workspaces=[{id:'tasks',reservedRole:'tasks_home',name:'Tasks'}]
      const tabs=Array.from({length:20},(_,i)=>({kind:'task',workspaceId:'tasks',conversationId:'c'+i,name:'Task '+i}))
      closeCodevalancheStudioHomeBoard()
      updateCodevalancheStudioProjectTabs(()=>({tabs,closed:[],home:null}))
      for (const tab of tabs) writeStoredComposerDraftState(subject,'tasks',tab.conversationId,buildStudioChatComposerDraft({
        body:'draft-'+tab.conversationId,attachments:[],attachmentBatchId:'batch',workspaceRevision:'rev',modelId:'fixture',reasoningEffort:null,mode:'ask'
      }))
      let reads=0, selected='c0'
      const unread=Array.from({length:1000},(_,i)=>({get workspaceId(){reads++;return i===4?'other':'tasks'},conversationId:'c'+i}))
      window.icons=0
      window.unread=unread.slice()
      window.running=tabs.slice(0,3).map(tab=>({...tab,liveness:'live',needsAttention:null,activeChildCount:2}))
      const render=()=>root.render(<CodevalancheStudioProjectTabBar workspaces={workspaces} selectedWorkspaceId="tasks"
        selectedConversationId={selected} selectedConversationTitle={tabs.find(tab=>tab.conversationId===selected).name}
        onNavigateWorkspace={nav=>{selected=nav.conversationId;render()}} sidebarCollapsed={false} desktopActions={null}/>)
      flushSync(render)
      const buttons=()=>[...document.querySelectorAll('[data-testid="project-tab"]')]
      const label=i=>buttons()[i].getAttribute('aria-label')
      window.measure=()=>{
        const before=[label(0),label(4),label(19)]
        reads=window.icons=0
        flushSync(()=>buttons()[19].click())
        const switched={reads,icons:window.icons,route:window.route,selected}
        reads=window.icons=0
        window.running=window.running.map((row,i)=>i===1?{...row,needsAttention:'approval'}:row)
        flushSync(render)
        const poll={reads,icons:window.icons,label:label(1)}
        reads=window.icons=0
        window.unread=unread.slice(3)
        flushSync(render)
        const changed={reads,icons:window.icons,labels:[label(0),label(1),label(2),label(4),label(19)]}
        window.unread=[]
        flushSync(render)
        const cleared=[label(1),label(19)]
        // Navigate with a button which was inactive throughout the previous updates.
        flushSync(()=>buttons()[6].click())
        const back=[selected,buttons()[6].getAttribute('aria-selected'),buttons()[19].tabIndex]
        flushSync(()=>buttons()[6].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',altKey:true,bubbles:true})))
        const moved=label(7)
        // At the end of the row the tab stays, and the window does not get the key as Back.
        const atEnd=[!buttons()[0].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true})),label(0)]
        // Only the tabs that move are marked: Alt with an arrow leaves from Home, so it asks there.
        const marked=[...document.querySelectorAll('.cv-tab-main')].filter(tab=>(tab.dataset.testid==='project-tab')!==tab.hasAttribute('data-tab-moves')).length
        const drafts=tabs.map(tab=>readStoredComposerDraftState(subject,'tasks',tab.conversationId,'rev')?.body)
        return {before,switched,poll,changed,cleared,back,moved,atEnd,marked,drafts}
      }
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const result = await page.evaluate(() => Reflect.get(window, "measure")())
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(errors, [])
  assert.equal(await page.evaluate(() => Reflect.get(window, "childrenSeen")), 2, "the activity report must still see running child agents")
  assert.equal(result.switched.selected, "c19")
  assert.match(result.switched.route, /c19/)
  assert.deepEqual(result.drafts, Array.from({ length: 20 }, (_, i) => "draft-c" + i))
  assert.deepEqual(result.before, ["Task 0: 1 waiting for you", "Task 4", "Task 19: 1 waiting for you"])
  assert.equal(result.poll.label, "Task 1: 1 waiting for you")
  assert.deepEqual(result.changed.labels, ["Task 0: Working", "Task 1: 1 waiting for you", "Task 2: Working", "Task 4", "Task 19: 1 waiting for you"])
  assert.deepEqual(result.cleared, ["Task 1: 1 waiting for you", "Task 19"])
  assert.deepEqual(result.back, ["c6", "true", -1])
  assert.equal(result.moved, "Task 6")
  assert.deepEqual(result.atEnd, [true, "Task 0: Working"])
  assert.equal(result.marked, 0)
  assert.equal(result.switched.reads, 0)
  assert.equal(result.poll.reads, 0)
  assert.equal(result.changed.reads, 997)
  assert.equal(result.switched.icons, 2)
  assert.ok(result.poll.icons <= 1)
})
