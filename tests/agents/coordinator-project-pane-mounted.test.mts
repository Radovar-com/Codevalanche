import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// F01 (23 Dec 2026): the project pane's destinations, the header's numbers and a thread's own line, from one team.
const at = "2026-12-22T10:00:00Z"
const task = (id: string, more: object = {}) => ({ assignmentId: id, conversationId: `chat-${id}`, title: id, state: "running", updatedAt: at, modelId: "codex:gpt-6", ownerStatus: { group: "working" }, ...more })
const tasks = [
  task("Login", { effort: "high", access: "autonomous", worktreePath: "C:/private/copy", started: { why: "cut_off", atMs: 1_700_000_000_000 }, steps: [{ done: true }, { done: false }] }),
  task("Logo", { state: "verified", ownerStatus: { group: "can_close" } }),
  task("Old", { state: "stopped", ownerStatus: { group: "closed" } }), task("Import", { state: "error", nativeError: { outcome: "failed" } }),
]
const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks, coordinatorConversationId: "coord", coordinatorStop: { stopped: 1, working: 2 } }, view: { waiting: [], waitingConversationIds: ["chat-Pay"] }, running: [],
  titles: new Map([["chat-Pay", "Pay"]]), coordinatorTitle: "Coordinator" } as never)

test("one destination at a time, kept per project; the header opens it; a thread says how it stands and what it runs with", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>require('react').createElement('p',null,'Project memory')" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": "exports.useCodevalancheStudioTeam=()=>({team:window.__team,failed:false,staleSinceMs:window.__stale??null,retry(){},openPanel(){window.__opened.push('panel')}})",
      "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>({workspaceId:window.__workspace,conversationId:'coord',openThread(id){window.__opened.push(id)}})",
      "app/studio/_components/useCodevalancheAgentLimitReset": "exports.useCodevalancheAgentLimitReset=()=>null",
      "app/studio/_components/CodevalancheStudioSidebarDecisions": "exports.getDecisionRequestRef=()=>null",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectPanel as Panel} from '@/app/studio/_components/CodevalancheStudioProjectPanel';
      import {CodevalancheStudioTeamHeaderCounts as Counts} from '@/app/studio/_components/CodevalancheStudioTeamHeaderCounts';
      import {CodevalancheStudioTeamThreadDetails as Details} from '@/app/studio/_components/CodevalancheStudioTeamThreadDetails';
      const load=window.fetch;window.fetch=(input,init)=>String(input?.url??input).includes("/api/codevalanche-desktop/settings")?Promise.resolve(Response.json({ok:false,error:"settings_unavailable"},{status:503}))
        :String(input?.url??input).includes("view=turns")?Promise.resolve(Response.json({ok:true,view:{used:{totalTokens:9000,newTokens:4000,inputNewTokens:3000},share:null,runCount:1,reportedRunCount:1,turns:[]}})):load(input,init);
      Object.assign(window,{__team:${JSON.stringify(team)},__opened:[],__workspace:'w1',__access:'autonomous'});const tasks=${JSON.stringify(tasks)};
      function App(){const [gone,setGone]=React.useState('Old thread'),[,draw]=React.useState(0);window.__move=id=>{window.__workspace=id;draw(n=>n+1)};
        return <><Counts/><Panel controls={null} results={<p>Two results</p>} gone={gone} onNoticed={()=>setGone(null)}/><Details conversationId="chat-Login" task={{...tasks[0],waitingForLimit:true,access:window.__access}}/><Details conversationId="chat-nobody" task={tasks[1]}/></>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 700, height: 900 } })
  page.setDefaultTimeout(5_000)
  const opened = () => page.evaluate(() => (window as any).__opened)

  const counts = page.getByTestId("coordinator-team-counts")
  assert.equal(await counts.innerText(), "1 to decide · Needs attention: 1 · 1 in progress · 1 finished", "a stopped one is not a finished one")
  // N30: when the panel's numbers are old, this line says so too, in its description.
  assert.doesNotMatch((await counts.getAttribute("title"))!, /Could not update/)
  await page.evaluate(() => { const w = window as any; w.__stale = Date.now() - 13 * 60_000; w.__move("w1") })
  for (const name of ["title", "aria-label"]) assert.match((await counts.getAttribute(name))!, /1 in progress · 1 finished\. Could not update\. This is how things were 13\D/, name)
  await page.evaluate(() => { const w = window as any; w.__stale = null; w.__move("w1") })
  await counts.click()
  assert.match(await page.getByTestId("project-panel-gone").innerText(), /“Old thread” is not in the project any more/)
  await page.getByTestId("project-panel-gone").getByRole("button").click()
  assert.equal(await page.getByTestId("project-panel-gone").count(), 0)

  const tab = (name: RegExp) => page.getByTestId("project-panel-tabs").getByRole("tab", { name })
  await tab(/Results/).click()
  await page.getByText("Two results").waitFor()
  assert.equal(await page.getByTestId("team-panel").count(), 0, "one destination at a time")
  // F04-D12: the project's pause is there in every destination, once.
  const pause = page.getByTestId("project-pause"), paused = page.getByTestId("project-paused")
  assert.equal(await pause.count(), 1, "Pause beside the results")
  await page.evaluate(() => { const w = window as any; w.__team = { ...w.__team, pause: { atMs: 1_000, coordinatorStopping: false, running: [], resumes: [] } }; w.__move("w1") })
  for (const name of [/Context/, /Threads/, /Results/]) {
    await tab(name).click()
    await paused.waitFor()
    assert.deepEqual([await paused.count(), await pause.count()], [1, 0], String(name))
  }
  await page.evaluate(() => { const w = window as any; w.__team = { ...w.__team, pause: null }; w.__move("w1") })
  await pause.waitFor()
  await page.evaluate(() => (window as any).__move("w2"))
  await page.getByTestId("team-panel").waitFor()
  await page.evaluate(() => (window as any).__move("w1"))
  await page.getByText("Two results").waitFor()
  await tab(/Context/).click()
  await page.getByText("Project memory").waitFor()
  await tab(/Threads/).click()
  assert.match(await page.getByTestId("coordinator-stop-effect").innerText(), /Agents stopped with it: 1\. Agents still working: 2/)
  await page.locator('[data-conversation-id="chat-Login"]').click()
  assert.deepEqual(await opened(), ["panel", "chat-Login"])

  assert.equal(await page.getByTestId("project-thread-state").count(), 1, "a chat outside the team has no line")
  assert.match(await page.getByTestId("project-thread-state").innerText(), /1 of 2/)
  await page.getByTestId("project-thread-state").getByRole("button", { name: "Details" }).click()
  const details = await page.getByTestId("project-thread-details").innerText()
  for (const words of ["cut off, so it was started again", "High", "Its own copy of the project", "On this computer", "Autonomous"]) assert.ok(details.includes(words), `${words} in ${details}`)
  assert.match(details, /Codex · The provider/u, "whose limit it waits for, and that no hour was given")
  assert.ok(!details.includes("private"), "the folder's path stays off the screen")
  await page.evaluate(() => { (window as any).__access = "readOnly"; (window as any).__move("w1") })
  await page.getByTestId("project-thread-details").getByText("Read only").waitFor()
  assert.ok(!(await page.getByTestId("project-thread-details").innerText()).includes("Autonomous"), "a verifier that may only read is said so")
  assert.deepEqual(errors, [])
})
