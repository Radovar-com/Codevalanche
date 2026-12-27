import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// F04 (23 Dec 2026): another agent takes over; the row never says it did before the old one stopped.

const task = (id: string, more: object = {}) => ({ assignmentId: id, conversationId: `chat-${id}`, title: `Work ${id}`, state: "running", modelId: "small", effort: "high", ownerStatus: { group: "working" }, ...more })
const tasks = [task("a", { worktreePath: "C:/private/copy", copyBase: { branch: "main", commit: "abc" } }), task("b", { stopping: true, takeover: { state: "stopping", by: null } }),
  task("c", { state: "stopped", takeover: { state: "started", by: "d" } }), task("d", { takesOver: { agentId: "c", title: "Work c" } }), task("e", { state: "stopped", takeover: { state: "failed", by: null } })]
const team = buildCodevalancheStudioTeam({ workspaceId: "w1", running: [], coordinatorTitle: "Coordinator", view: { waiting: [], waitingConversationIds: [] }, overview: { coordinatorConversationId: "coord", tasks } } as never)

test("a takeover is told by its step", () => {
  assert.deepEqual(team.rows.map(row => `${row.section}:${row.state}`), ["working:working", "working:takeover_waits", "finished:taken_over", "working:working", "attention:takeover_failed"])
})

test("the owner sees what goes along, keeps the model and effort, and a refusal keeps the window", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": "exports.useCodevalancheStudioTeam=()=>({team:window.__team})",
      "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>({workspaceId:'w1',refresh(){window.__refreshed++}})" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioTeamThreadDetails as Details} from '@/app/studio/_components/CodevalancheStudioTeamThreadDetails';
      window.__team=${JSON.stringify(team)};window.__sent=[];window.__refuse=null;window.__refreshed=0;const tasks=${JSON.stringify(tasks)};
      window.fetch=async(url,init)=>{if(!init?.body)return Response.json({ok:false},{status:503});const body=JSON.parse(init.body);
        if(body.action==='plan_options'&&window.__slow)await new Promise(done=>{window.__answer=done});
        if(body.action==='plan_options')return Response.json({ok:true,options:{agents:[],models:[{model:'small',name:'Small',tool:null,efforts:['low','high']},{model:'big',name:'Big',tool:null,efforts:null}]}});
        window.__sent.push(body);return window.__refuse?Response.json({ok:false,error:window.__refuse},{status:409}):Response.json({ok:true,takeover:{state:'stopping',agentId:null}})};
      createRoot(document.getElementById('root')).render(<>{tasks.map(task=><section key={task.assignmentId} data-row={task.assignmentId}><Details conversationId={task.conversationId} task={task}/></section>)}</>);window.__ready=true;
    `,
  }), { viewport: { width: 700, height: 900 } })
  page.setDefaultTimeout(8_000)
  const details = (id: string) => page.locator(`[data-row="${id}"]`).getByTestId("project-thread-state").getByRole("button").click()
  await details("a")
  assert.match(await page.getByTestId("project-thread-details").innerText(), /Its own copy, made from branch main/)
  await page.getByTestId("agent-takeover").click()
  const dialog = page.getByTestId("agent-takeover-dialog")
  await page.getByTestId("agent-takeover-model").filter({ hasText: "Small" }).waitFor()
  assert.match(await dialog.innerText(), /stopped first[\s\S]*private memory[\s\S]*High/)
  assert.ok(!(await dialog.innerText()).includes("private/copy"))
  await dialog.getByRole("textbox").fill("Finish the tests")
  await page.evaluate(() => { (window as any).__refuse = "missions_takeover_cannot_start" })
  await page.getByTestId("agent-takeover-dialog-confirm").click()
  await page.getByRole("alert").filter({ hasText: "This agent was not stopped" }).waitFor()
  assert.equal(await dialog.getByRole("textbox").inputValue(), "Finish the tests")
  await page.evaluate(() => { (window as any).__refuse = null })
  await page.getByTestId("agent-takeover-dialog-confirm").click()
  await dialog.waitFor({ state: "hidden" })
  const sent = await page.evaluate(() => (window as any).__sent)
  assert.deepEqual(sent[1], { action: "take_over", assignmentId: "a", model: "small", effort: "high", note: "Finish the tests" })
  assert.equal(await page.evaluate(() => (window as any).__refreshed), 2)

  // Opened again: a list that comes late does not put its own model back over the owner's choice.
  await page.getByTestId("agent-takeover").click()
  await page.getByTestId("agent-takeover-model").click()
  await page.getByRole("menuitemradio", { name: "Big" }).click()
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  await page.evaluate(() => { (window as any).__slow = true })
  await page.getByTestId("agent-takeover").click()
  await page.getByTestId("agent-takeover-model").click()
  await page.getByRole("menuitemradio", { name: "Big" }).click()
  await page.evaluate(() => { (window as any).__answer() })
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))))
  assert.match(await page.getByTestId("agent-takeover-model").innerText(), /Big/)
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })

  await page.keyboard.press("Escape")
  await details("b")
  await page.getByTestId("project-thread-details").waitFor()
  assert.equal(await page.getByTestId("agent-takeover").count(), 0, "one takeover at a time")
  assert.deepEqual(errors, [])
})

test("an almost full conversation offers to go on here or in a new thread, and does nothing by itself", async t => {
  const used = { totalTokens: 1200, inputTokens: null, outputTokens: 200, cacheReadTokens: 700, cacheWriteTokens: 100, cacheHitRate: 0.7, inputNewTokens: 200, newTokens: 500, turns: 1 }
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": "exports.useCodevalancheStudioTeam=()=>({team:window.__team})",
      "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>({workspaceId:'w1',refresh(){}})" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioTeamThreadDetails as Details} from '@/app/studio/_components/CodevalancheStudioTeamThreadDetails';
      window.__team=${JSON.stringify(team)};window.__sent=[];const tasks=${JSON.stringify([tasks[0], tasks[3]])};
      const context={a:{used:168000,window:200000,percent:84,at:'2026-12-23T10:00:00.000Z'},d:{used:42000,window:200000,percent:21,at:null}};
      window.fetch=async(url,init)=>{if(!init?.body)return Response.json({ok:true,view:{total:0,turns:[],used:${JSON.stringify(used)},share:null,projectNewTokens:500,runCount:0,reportedRunCount:0,context:context[new URL(url,'http://x').searchParams.get('assignmentId')]}});
        const body=JSON.parse(init.body);if(body.action==='plan_options')return Response.json({ok:true,options:{agents:[],models:[{model:'small',name:'Small',tool:null,efforts:['low','high']}]}});
        window.__sent.push(body);return Response.json({ok:true,takeover:{state:'stopping',agentId:null}})};
      createRoot(document.getElementById('root')).render(<>{tasks.map(task=><section key={task.assignmentId} data-row={task.assignmentId}><Details conversationId={task.conversationId} task={task}/></section>)}</>);window.__ready=true;
    `,
  }), { viewport: { width: 420, height: 900 } })
  page.setDefaultTimeout(8_000)
  const line = (id: string) => page.locator(`[data-row="${id}"]`).getByTestId("thread-usage"), offer = page.getByTestId("thread-almost-full")
  await line("d").click()
  assert.match(await page.getByTestId("thread-usage-dialog").innerText(), /Context used\s*21% · 42K \/ 200K/)
  assert.equal(await offer.count(), 0, "there is room left")
  await page.keyboard.press("Escape")
  await page.getByTestId("thread-usage-dialog").waitFor({ state: "hidden" })

  assert.match(await line("a").innerText(), /Context used 84%/)
  await line("a").click()
  await offer.getByRole("button", { name: "Continue here" }).click()
  await page.getByTestId("thread-usage-dialog").waitFor({ state: "hidden" })
  assert.deepEqual(await page.evaluate(() => (window as any).__sent), [])

  await line("a").click()
  await page.getByTestId("agent-fresh-thread").click()
  const dialog = page.getByTestId("agent-takeover-dialog")
  await page.getByTestId("agent-takeover-model").filter({ hasText: "Small" }).waitFor()
  assert.match(await dialog.innerText(), /new thread[\s\S]*stopped first[\s\S]*not sent along[\s\S]*private memory/)
  assert.doesNotMatch(await dialog.innerText(), /save|cheaper/i)
  await page.getByTestId("agent-takeover-dialog-confirm").click()
  await dialog.waitFor({ state: "hidden" })
  assert.deepEqual(await page.evaluate(() => (window as any).__sent), [{ action: "take_over", assignmentId: "a", model: "small", effort: "high" }])
  assert.deepEqual(errors, [])
})
