import assert from "node:assert/strict"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioCoordinatorAwayLine, codevalancheStudioAwayNewsRevision, type AwayVisit } from "../../app/studio/_components/codevalancheStudioCoordinatorAwayModel.ts"
import { readCodevalancheStudioClosedRequest } from "../../app/studio/_components/codevalancheStudioClosedRequest.ts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"

// F05 (23 Dec 2026): a change opens where it is answered or where it happened, and is read only once it opened.
const people = [{ agentId: "Build", title: "Build", conversationId: "chat-Build", attempt: 2, status: "verified" }]
const changes: AwayVisit["changes"] = [
  { identity: "decision:question:q2", kind: "decision", decisionId: "question:q2", author: { kind: "coordinator" }, state: { state: "open" } },
  { identity: "decision:routine:r9", kind: "decision", asks: "routine", decisionId: "routine:r9", author: { kind: "coordinator" }, state: { state: "open" } },
  { identity: "decision:routine:r8", kind: "decision", asks: "routine", decisionId: "routine:r8", author: { kind: "coordinator" }, state: { state: "open" } },
  { identity: "decision:check:c1", kind: "decision", asks: "check", decisionId: "check:c1", agentId: "Build", author: { kind: "worker", agentId: "Build", title: "Build" }, state: { state: "open" } },
  { identity: "worker:Build", kind: "verified", agentId: "Build", title: "Build", attempt: 2, recovered: true, failedRunId: "run-1", state: { attempt: 2 }, request: { id: "run-new", current: true, atMs: Date.UTC(2026, 11, 22, 9) } },
  { identity: "worker:Docs", kind: "working", agentId: "Docs", title: "Docs", attempt: 1, state: { attempt: 1 }, request: { id: "run-old", current: false, atMs: Date.UTC(2026, 11, 21, 8, 5) } },
]
const question = (id: string) => ({ requestId: id, state: "open", question: `Question ${id}`, options: [{ label: "a", consequence: "The first way." }, { label: "b", consequence: "The second way." }], recommended: 0, atMs: 1 })
const overview = { coordinatorConversationId: "coord", threads: [], tasks: [], ownerQuestions: [question("q1"), question("q2")], checkRequests: [{ id: "c1", command: "npm test", cwd: "C:/lab", agentId: "Build", atMs: 1 }],
  ownerDecisions: { open: 1, items: [{ decisionId: "question:q2", kind: "coordinator_question", state: "open", author: { kind: "coordinator" }, destination: { conversationId: "coord", runId: null, agentId: null }, requestRef: "q2" }] },
  missionResult: { workers: people } }
const since = Date.UTC(2026, 11, 22, 10)
const view = { ...overview, visit: { since: { atMs: since }, changes } }

test("rules: what waits for the owner first, then work that goes on before finished work; a closed question is not answered", () => {
  const line = buildCodevalancheStudioCoordinatorAwayLine({ visit: { since: { atMs: 1 }, changes: [...changes,
    { identity: "worker:Old", kind: "reported", agentId: "Old", title: "Old" },
    { identity: "decision:merge:M", kind: "decision", asks: "merge", decisionId: "merge:M", agentId: "M", conversationId: "chat-M", author: { kind: "worker", agentId: "M", title: "M" } },
    { identity: "decision:question:q0", kind: "resolved", decisionId: "question:q0", author: { kind: "coordinator" }, outcome: { action: "dismissed", atMs: 1 } }] }, workers: people })
  const all = [...line.parts, ...line.rest]
  assert.deepEqual(all.map(part => part.text), ["coordinatorAsks", "waitsApproval", "waitsApproval", "waitsApproval", "waitsAnswer", "recovered", "working", "reported", "stopped"])
  assert.equal(all[4]!.target.conversationId, "chat-M")
  const at = (status: string) => codevalancheStudioAwayNewsRevision({ missionResult: { workers: [{ agentId: "A", attempt: 1, status }] } })
  assert.equal(at("working"), codevalancheStudioAwayNewsRevision({ missionResult: { workers: [] } }), "work that starts is not read for by itself")
  assert.notEqual(at("working"), at("failed"))
})

test("a request opens the list at its card, a repaired failure its failed attempt; what opened nothing stays unread", async t => {
  const decisions = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations: [{ id: "coord", title: "Coordinator" }], running: [], projections: new Map(), tasks: [], overview } as never)
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({push:to=>window.__opened.push(to),refresh(){}});" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/useCodevalancheStudioProjectDecisions": "exports.useCodevalancheStudioProjectDecisions=()=>({...window.__decisions,running:[],tasks:[],refreshOverview(){}})",
      "app/studio/_components/useCodevalancheStudioProjectsAttention": "exports.useCodevalancheStudioProjectsAttention=()=>window.__discovery",
      "app/studio/_components/useCodevalancheStudioProjectsViews": "exports.useCodevalancheStudioProjectsViews=()=>window.__snapshot",
      "app/studio/_components/useCodevalancheStudioProjectsNotifications": "exports.useCodevalancheStudioProjectsNotifications=()=>{}",
      "app/studio/_components/codevalancheStudioTeamContext": "exports.CodevalancheStudioTeamProvider=({children})=>children",
      "app/studio/_components/CodevalancheStudioAgentWindowCoordinator": "exports.CodevalancheStudioAgentWindowCoordinatorProvider=({children})=>children",
      "app/studio/_components/project-settings/CodevalancheStudioProjectSettingsWindow": "exports.CodevalancheStudioProjectSettingsWindow=()=>null",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorWorkspace as Workspace} from '@/app/studio/_components/CodevalancheStudioCoordinatorWorkspace';
      import {CodevalancheStudioCoordinatorAwayLine as Line} from '@/app/studio/_components/CodevalancheStudioCoordinatorAwayLine';
      import {CodevalancheStudioChatMessageView as Message} from '@/app/studio/_components/CodevalancheStudioChatMessageView';
      import {AgentActivity} from '@/app/studio/_components/AgentActivity';
      Object.assign(window,{__posts:[],__opened:[],__decisions:${JSON.stringify(decisions)},__discovery:{},__snapshot:{snapshot:{phase:'ready',overview:${JSON.stringify(overview)}},refresh(){}}});
      window.__view=${JSON.stringify(view)};
      window.fetch=async(url,init)=>{
        if(init?.method==='POST'){const body=JSON.parse(init.body);window.__posts.push(...Object.keys(body.seen??{}));
          window.__view={...window.__view,visit:{...window.__view.visit,changes:window.__view.visit.changes.filter(change=>!body.seen?.[change.identity])}};return Response.json({ok:true,visit:{atMs:2}})}
        return String(url).includes('visit=1')?Response.json({ok:true,view:window.__view}):Response.json({ok:true,conversations:[]})};
      const projects=[{id:'w1',name:'Lab',coordinatorSummary:{coordinatorConversationId:'coord'}}],none=new Map(),running=[];
      function App(){const [waits,setWaits]=React.useState(true);window.__waits=setWaits;
        const overview=React.useMemo(()=>waits?new Map([['w1',window.__snapshot.snapshot.overview]]):none,[waits]);
        return <><AgentActivity projects={projects} running={running} overview={overview} approvals={none} onOpen={()=>{}}/>
          <Workspace workspaceId="w1" conversationId="coord" onOpenFile={()=>{}} onOpenProjectThread={(id,ref)=>{window.__opened.push([id,ref]);return true}}><Line/></Workspace>
          <main data-codevalanche-chat-workspace="w1" data-codevalanche-chat-conversation="chat-Build"><Message messageId="m1" role="assistant" runId="run-1">It failed</Message><Message messageId="m2" role="assistant" runId="run-2">Fixed</Message></main></>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 700 } })
  page.setDefaultTimeout(8_000)
  const part = (identity: string) => page.locator(`[data-identity="${identity}"]`)
  const posts = () => page.evaluate(() => (window as any).__posts)
  const focused = () => page.evaluate(() => (document.activeElement?.closest("[data-decision-key],[data-decision-place]") as HTMLElement | null)?.dataset)

  const from = page.getByTestId("coordinator-away-since")
  assert.match(await from.innerText(), /^Since .*22/)
  assert.match(await from.getAttribute("title"), /2026.*(?:UTC|GMT|[A-Z]{3,4})/u, "the full time names its zone")

  // F05-16: the line is of the whole project; what belongs to another request says which, the one at work needs no words.
  await page.getByTestId("coordinator-away-more").click()
  const docs = page.locator('[data-testid="coordinator-away-rest"][data-identity="worker:Docs"]')
  assert.match(await docs.innerText(), /Docs.*\(another request, .*21.*\)/u)
  assert.match((await docs.getAttribute("title"))!, /2026/)
  assert.equal(await page.locator('[data-identity="worker:Build"]').getAttribute("title"), "Current request")
  assert.equal(await page.getByTestId("coordinator-away-request").count(), 1)
  await page.keyboard.press("Escape")

  // From "+N more": closing the menu does not take the focus back from the card.
  await page.getByTestId("coordinator-away-more").click()
  await page.locator('[data-testid="coordinator-away-rest"][data-identity="decision:check:c1"]').click()
  await page.waitForFunction(() => document.activeElement?.closest("[data-decision-place]"))
  assert.equal((await focused())!.decisionPlace, "check:c1")
  await settled(page)
  assert.equal((await focused())?.decisionPlace, "check:c1")
  await page.keyboard.press("Escape")

  // The second question waits behind the first: the list opens at the one the owner can answer.
  await part("decision:question:q2").click()
  await page.waitForFunction(() => document.activeElement?.closest("[data-decision-key]"))
  assert.equal((await focused())!.decisionKey, "coordinator_question:q1")
  await page.waitForFunction(() => (window as any).__posts.length === 2)
  await page.keyboard.press("Escape")
  await part("worker:Build").click()
  await page.waitForFunction(() => (document.activeElement as HTMLElement)?.dataset.messageId === "m1")
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), [["chat-Build", "run:run-1"]])
  assert.deepEqual(await posts(), ["decision:check:c1", "decision:question:q2", "worker:Build"])

  // Nothing waits in the list any more, and a thread that is not there: nothing opens, so nothing is read.
  await page.evaluate(() => (window as any).__waits(false))
  await page.getByTestId("agent-activity").waitFor({ state: "detached" })
  await part("decision:routine:r9").click()
  await part("worker:Docs").click()
  await settled(page)
  assert.equal((await posts()).length, 3)
  await page.getByTestId("coordinator-away-read").click()
  await page.getByTestId("coordinator-away-line").waitFor({ state: "detached" })
  assert.deepEqual(errors, [])
})

test("the news that the Coordinator's question closed opens its conversation and is read", async t => {
  const closed = { decisionId: "question:q2", kind: "coordinator_question", state: "resolved", author: { kind: "coordinator" }, destination: { conversationId: "coord", runId: null, agentId: null }, requestRef: "q2" }
  const visit = { since: { atMs: since }, changes: [{ identity: "decision:question:q2", kind: "resolved", decisionId: "question:q2", author: { kind: "coordinator" }, outcome: { action: "answered", atMs: 1 }, state: { state: "resolved", outcome: "answered" } }] }
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>window.__surface" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorAwayLine as Line} from '@/app/studio/_components/CodevalancheStudioCoordinatorAwayLine';
      Object.assign(window,{__posts:[],__opened:[]});
      const decisions={open:0,items:[${JSON.stringify(closed)}]};
      window.__surface={workspaceId:'w1',conversationId:'coord',overview:{tasks:[],ownerDecisions:decisions},
        openThread:(id,ref)=>{window.__opened.push([id,ref??null]);return ref?.startsWith('coordinator-decision:')?false:undefined}};
      window.fetch=async(url,init)=>{if(init?.method==='POST'){window.__posts.push(...Object.keys(JSON.parse(init.body).seen??{}));return Response.json({ok:true,visit:{atMs:2}})}
        return Response.json({ok:true,view:{coordinatorConversationId:'coord',threads:[],ownerDecisions:decisions,missionResult:{workers:[]},visit:${JSON.stringify(visit)}}})};
      createRoot(document.getElementById('root')).render(<Line/>);window.__ready=true;`,
  }), { viewport: { width: 900, height: 700 } })
  await page.locator('[data-identity="decision:question:q2"]').click()
  await settled(page)
  assert.deepEqual(await page.evaluate(() => [(window as any).__opened, (window as any).__posts]), [[["coord", null]], ["decision:question:q2"]])
})

test("a link to a failed attempt that is not on the screen does not say that a question closed", () => {
  const task = { assignmentId: "a1", conversationId: "chat-Build", ownerStatus: { group: "can_close" } }
  assert.equal(readCodevalancheStudioClosedRequest({ workspaceId: "w1", conversationId: "chat-Build", ref: "run:run-1" }, { coordinatorConversationId: "coord", tasks: [task] } as never), null)
})
