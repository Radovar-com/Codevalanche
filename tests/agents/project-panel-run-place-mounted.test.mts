import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// F01-10 (23 Dec 2026): a row that failed or reported opened its thread at the end, not where that happened.
const task = (id: string, more: object) => ({ assignmentId: id, conversationId: `chat-${id}`, title: id, updatedAt: "2026-12-22T10:00:00Z", modelId: "m", ownerStatus: { group: "working" }, ...more })
const tasks = [
  task("Import", { state: "error", nativeError: { outcome: "failed", reason: "x" }, lastRunId: "run-2" }),
  task("Docs", { state: "reported", ownerStatus: { group: "to_check" }, lastRunId: "run-5" }),
  task("Silent", { state: "error", nativeError: { outcome: "failed", reason: "x" }, lastRunId: "run-8" }),
  task("Login", { state: "running" }),
]
const overview = { coordinatorConversationId: "coord", tasks, ownerDecisions: { open: 0, items: [] } }
const decisions = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations: [], running: [], projections: new Map(), tasks, overview } as never)
const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view: decisions, running: [], coordinatorTitle: "Coordinator" } as never)

test("a row that ended opens at its attempt's last message, read from its first line; work under way opens at its end", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});", "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/useCodevalancheStudioProjectDecisions": "exports.useCodevalancheStudioProjectDecisions=()=>({...window.__decisions,running:[],tasks:[],refreshOverview(){}})",
      "app/studio/_components/useCodevalancheStudioProjectsAttention": "exports.useCodevalancheStudioProjectsAttention=()=>window.__discovery",
      "app/studio/_components/useCodevalancheStudioProjectsViews": "exports.useCodevalancheStudioProjectsViews=()=>window.__snapshot",
      "app/studio/_components/useCodevalancheStudioProjectsNotifications": "exports.useCodevalancheStudioProjectsNotifications=()=>{}",
      "app/studio/_components/codevalancheStudioTeamContext": "exports.CodevalancheStudioTeamProvider=({children})=>children;exports.useCodevalancheStudioTeam=()=>({team:window.__team,failed:false,staleSinceMs:null,retry(){},openPanel(){}})",
      "app/studio/_components/CodevalancheStudioAgentWindowCoordinator": "exports.CodevalancheStudioAgentWindowCoordinatorProvider=({children})=>children;exports.useCodevalancheStudioAgentWindowCoordinator=()=>({workspaceId:'w1',conversationId:'coord',overview:window.__snapshot.snapshot.overview})",
      "app/studio/_components/project-settings/CodevalancheStudioProjectSettingsWindow": "exports.CodevalancheStudioProjectSettingsWindow=()=>null",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorWorkspace as Workspace} from '@/app/studio/_components/CodevalancheStudioCoordinatorWorkspace';
      import {CodevalancheStudioProjectPanel as Panel} from '@/app/studio/_components/CodevalancheStudioProjectPanel';
      import {CodevalancheStudioClosedRequestNotice as Notice} from '@/app/studio/_components/CodevalancheStudioClosedRequestNotice';
      import {CodevalancheStudioChatMessageView as Message} from '@/app/studio/_components/CodevalancheStudioChatMessageView';
      import {followCodevalancheStudioRequestAnchor as follow,studioRunRef} from '@/app/studio/_components/codevalancheStudioRequestAnchor';
      Object.assign(window,{__opened:[],__done:0,__decisions:${JSON.stringify(decisions)},__team:${JSON.stringify(team)},__discovery:{},__snapshot:{snapshot:{phase:'ready',overview:${JSON.stringify(overview)}},refresh(){}}});
      window.__follow=(run,timeoutMs=200)=>follow({workspaceId:'w1',conversationId:'chat-Silent',requestEventRef:studioRunRef(run),timeoutMs,onDone:()=>window.__done++});
      window.fetch=async()=>Response.json({ok:true,conversations:[]});
      const chats={'chat-Import':[['a1','run-1','Older'],['a2','run-2','Starting'],['a3','run-2','It failed'],['a4','run-3','Later words']],'chat-Docs':[['d1','run-5','tall'],['d2','run-6','Later words']],'chat-Silent':[['s1','run-7','Older']]};
      function App(){const [open,setOpen]=React.useState('chat-Silent');
        return <><Workspace workspaceId="w1" conversationId="coord" onOpenFile={()=>{}} onOpenProjectThread={(id,ref)=>{window.__opened.push([id,ref]);setOpen(id);return true}}><div style={{height:380,display:'flex',flexDirection:'column'}}><Panel controls={null} results={null}/></div></Workspace>
          <main key={open} data-codevalanche-chat-workspace="w1" data-codevalanche-chat-conversation={open} style={{height:300,overflowY:'auto'}}><Notice conversationId={open}/>
            {(chats[open]??[]).map(([id,run,text])=><Message key={id} messageId={id} role="assistant" runId={run}>{text==='tall'?<div style={{height:2000}}>Report</div>:<div style={{height:200}}>{text}</div>}</Message>)}</main></>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 700 }, initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(8_000)
  const row = (id: string) => page.locator(`[data-team-row][data-conversation-id="chat-${id}"]`)
  const focused = (id: string) => page.waitForFunction(id => (document.activeElement as HTMLElement)?.dataset.messageId === id, id)

  await row("Import").click()
  await focused("a3")
  await row("Docs").click()
  await focused("d1")
  const [top, edge] = await page.evaluate(() => [document.activeElement!.getBoundingClientRect().top, document.querySelector("main")!.getBoundingClientRect().top])
  assert.ok(top! >= edge! - 1 && top! < edge! + 150, `a long report starts at its first line: ${top} / ${edge}`)
  await row("Login").click()
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), [["chat-Import", "run:run-2"], ["chat-Docs", "run:run-5"], ["chat-Login", undefined]])

  // The latest attempt left no message: the end is its place, and nothing is said to be closed or missing.
  await row("Silent").click()
  await page.evaluate(() => (window as any).__follow("run-8"))
  await page.waitForFunction(() => (window as any).__done === 1)
  assert.equal(await page.locator('[data-testid="closed-request"],[data-testid="missing-message"]').count(), 0)
  // An earlier attempt that is not here is said, as an old message is; it is no question that closed.
  await page.evaluate(() => (window as any).__follow("run-1"))
  await page.getByTestId("missing-message").waitFor()
  assert.equal(await page.getByTestId("closed-request").count(), 0)
  // Whoever already writes when the attempt appears keeps the cursor, and every letter.
  await page.evaluate(() => {
    document.body.append(Object.assign(document.createElement("textarea"), { id: "writing" }));
    (window as any).__follow("run-9", 5_000)
  })
  await page.locator("#writing").pressSequentially("one ")
  await page.evaluate(() => {
    const late = Object.assign(document.createElement("div"), { textContent: "Late" })
    late.dataset.messageRunId = "run-9"; document.querySelector("main")!.append(late)
  })
  // The panel looks for the late message on every frame: a few of them, and it would have taken the cursor.
  await page.evaluate(async () => { for (let i = 0; i < 10; i++) await new Promise(frame => requestAnimationFrame(frame)) })
  await page.keyboard.type("more")
  assert.equal(await page.locator("#writing").inputValue(), "one more")
  assert.deepEqual(errors, [])
})
