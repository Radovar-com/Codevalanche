import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { describeCodevalancheStudioTeamRow } from "../../app/studio/_components/codevalancheStudioTeamText.ts"

// F04 (23 Dec 2026): the project's pause in the panel says what is true and resumes only what the owner left ticked.

const task = (id: string, more: object = {}) => ({ assignmentId: id, conversationId: `chat-${id}`, title: `Work ${id}`, state: "running", ownerStatus: { group: "working" }, ...more })
const team = buildCodevalancheStudioTeam({ workspaceId: "w1", running: [], coordinatorTitle: "Coordinator", view: { waiting: [], waitingConversationIds: [] }, overview: {
  coordinatorConversationId: "coord", tasks: [task("a", { pausedWithProject: true }), task("b", { pausedWithProject: true }), task("c", { state: "queued" })],
  pause: { atMs: 1_000, coordinatorStopping: true, running: [{ agentId: "a", why: "stop_unconfirmed" }], resumes: ["a", "b", "c"] } } } as never)

test("a paused agent waits, it is neither working nor stopped, and the pause names its agents", () => {
  assert.deepEqual(team.rows.map(row => `${row.section}:${row.state}`), ["waiting:paused", "waiting:paused", "waiting:queued"])
  assert.equal(describeCodevalancheStudioTeamRow(team.rows[0]!, key => key, () => ""), "studio.coordinator.pause.row")
  assert.deepEqual(team.pause?.running, [{ agentId: "a", why: "stop_unconfirmed", title: "Work a" }])
})

test("a stop nobody confirmed asks for attention and is never called stopped", () => {
  const { rows, coordinatorStop } = buildCodevalancheStudioTeam({ workspaceId: "w1", running: [], coordinatorTitle: "Coordinator", view: { waiting: [], waitingConversationIds: [] }, overview: {
    coordinatorConversationId: "coord", coordinatorStop: { stopped: 2, working: 1 }, tasks: [task("a", { stopping: true }), task("b", { stopping: true, stopUnconfirmed: true })] } } as never)
  assert.deepEqual(rows.map(row => `${row.section}:${row.state}`), ["working:stopping", "attention:stop_unconfirmed"])
  assert.equal(describeCodevalancheStudioTeamRow(rows[1]!, key => key, () => ""), "studio.coordinator.why.stopUnconfirmed")
  assert.deepEqual(coordinatorStop, { stopped: 2, working: 1 })
})

test("pause at once; resume says who goes on and leaves out the unticked; a refusal keeps the pause", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectPauseButton as Button,CodevalancheStudioProjectPauseNotice as Notice} from '@/app/studio/_components/CodevalancheStudioProjectPause';
      window.__sent=[];window.__refuse=false;window.__changed=0;
      window.fetch=async(url,init)=>{if(!init?.body)return Response.json({ok:false},{status:503});window.__sent.push(JSON.parse(init.body));return window.__refuse?Response.json({ok:false,error:'x'},{status:409}):Response.json({ok:true})};
      function App(){const [pause,setPause]=React.useState(null);window.__pause=setPause;
        const changed=()=>window.__changed++;
        return pause?<Notice workspaceId="w1" pause={pause} onChanged={changed}/>:<Button workspaceId="w1" onChanged={changed}/>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 500, height: 600 } })
  page.setDefaultTimeout(8_000)
  const read = (name: string) => page.evaluate((name: string) => (window as any)[name], name)
  await page.getByTestId("project-pause").click()
  await page.waitForFunction(() => (window as any).__changed === 1)
  assert.deepEqual(await read("__sent"), [{ action: "pause_project" }])

  await page.evaluate((pause: unknown) => (window as any).__pause(pause), team.pause)
  const running = page.getByTestId("project-paused-running").locator("li")
  assert.deepEqual(await running.evaluateAll((rows: Element[]) => rows.map(row => row.getAttribute("data-why"))), ["stopping", "stop_unconfirmed"])
  assert.match(await running.nth(1).innerText(), /Work a.*has not confirmed/)
  await page.getByTestId("project-resume").click()
  await page.getByRole("checkbox", { name: "Work b" }).uncheck()
  await page.evaluate(() => { (window as any).__refuse = true })
  await page.getByTestId("project-resume-dialog-confirm").click()
  await page.getByRole("alert").filter({ hasText: "still on pause" }).waitFor()
  assert.equal(await read("__changed"), 1, "a refused resume is not told as done")
  await page.evaluate(() => { (window as any).__refuse = false })
  await page.getByTestId("project-resume-dialog-confirm").click()
  await page.getByTestId("project-resume-dialog").waitFor({ state: "hidden" })
  assert.deepEqual((await read("__sent")).at(-1), { action: "resume_project", leave: ["b"] })

  // Nothing to choose: no question.
  await page.evaluate((pause: unknown) => (window as any).__pause(pause), { ...team.pause, resumes: [] })
  await page.getByTestId("project-resume").click()
  await page.waitForFunction(() => (window as any).__changed === 3)
  assert.deepEqual((await read("__sent")).at(-1), { action: "resume_project", leave: [] })
  assert.deepEqual(errors, [])
})
