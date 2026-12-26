import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { startPlanBody, startPlanCanWaitFor, startPlanChoices } from "../../app/studio/_components/codevalancheStudioStartPlanModel.ts"
import { readCodevalancheStudioOwnerApprovals } from "../../app/studio/_components/codevalancheStudioOwnerApprovalsModel.ts"
import { countCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"

// F02 (23 Dec 2026): the plan shown first starts exactly as the owner left it.

const part = (title: string, after: object[] = [], more: object = {}) => ({ title, instructions: `Do ${title}`, result: `${title} works`, check: "npm test", model: null, effort: null, after, ...more })
const plan = { planId: "p".repeat(32), state: "open", atMs: 1, parts: [part("Git"), part("Screen", [{ part: 0 }], { model: "big", modelName: "Big", effort: "high" }), part("Notes", [{ part: 1 }])] } as never

test("a part never waits for itself, in a circle, or for one that does not start", () => {
  const choices = startPlanChoices(plan)
  assert.deepEqual([0, 1, 2].map(index => startPlanCanWaitFor(choices, index)), [[], [0], [0, 1]])
  choices[1]!.included = false
  assert.deepEqual(startPlanBody(plan, choices).parts, [{ part: 0, after: [] }, { part: 2, after: [] }])
  choices[1] = { ...choices[1]!, included: true, after: [{ agent: "agent_9", title: "Old" }] }
  choices[2]!.agent = "agent_1"
  assert.deepEqual(startPlanBody(plan, choices).parts, [{ part: 0, after: [] }, { part: 1, model: "big", effort: "high", after: ["agent_9"] }, { part: 2, agent: "agent_1" }])
})

test("a start cut short is finished with what the owner pressed Start on, not with the first plan", () => {
  const chosen = [{ part: 0, model: null, effort: null, agent: "agent_1", agentTitle: "Old helper", after: [] }, { part: 1, model: null, effort: null, agent: null, agentTitle: null, after: [{ part: 0 }] }]
  const cut = { ...plan as object, state: "starting", chosen } as never
  const choices = startPlanChoices(cut)
  assert.deepEqual(choices.map(choice => [choice.included, choice.agent, choice.model]), [[true, "agent_1", null], [true, null, null], [false, null, null]], "the Coordinator's model chosen over the plan's stays chosen")
  assert.deepEqual(startPlanBody(cut, choices).parts, [{ part: 0, agent: "agent_1" }, { part: 1, after: [0] }])
})

test("a waiting plan counts as one decision, also from a project's approvals alone", () => {
  assert.equal(countCodevalancheStudioDecisions({ workspaceId: "w1", running: [], overview: { tasks: [], coordinatorConversationId: "coord", startPlan: plan } } as never), 1)
  assert.equal(readCodevalancheStudioOwnerApprovals({ ok: true, ownerQuestions: [], startPlan: plan })?.coordinator?.startPlan, plan)
  assert.equal(readCodevalancheStudioOwnerApprovals({ ok: true, ownerQuestions: [], startPlan: "x" })?.coordinator?.startPlan, null)
})

test("change the model, the order and what is left out; a refusal says why and keeps the choices", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioStartPlanCard as Card} from '@/app/studio/_components/CodevalancheStudioStartPlanCard';
      import {SonnerToastHost as Toaster} from '@/app/_components/SonnerToastHost';
      window.__sent=[];window.__refuse=null;window.__changed=0;
      window.fetch=async(url,init)=>{if(!init?.body)return Response.json({ok:false},{status:503});const body=JSON.parse(init.body);
        if(body.action==='plan_options')return Response.json({ok:true,options:{agents:[{agentId:'agent_1',title:'Old helper'}],models:[{model:'small',name:'Small',tool:null,efforts:['low','high']},{model:'big',name:'Big',tool:null,efforts:['high']}]}});
        window.__sent.push(body);return window.__refuse?Response.json({ok:false,error:window.__refuse,message:'raw words',current:window.__current},{status:409}):Response.json({ok:true,started:{agents:[],refused:window.__left??[]}})};
      const plan=${JSON.stringify(plan)},cut={...plan,state:'starting',chosen:[{part:0,model:null,effort:null,agent:'agent_7',agentTitle:'Old hand',after:[]}]};
      function App(){const [now,setNow]=React.useState(plan);window.__cut=()=>setNow(cut);window.__open=()=>setNow(plan);return <><Toaster/><Card workspaceId="w1" plan={now} onChanged={()=>window.__changed++}/></>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 520, height: 900 } })
  page.setDefaultTimeout(8_000)
  const sent = () => page.evaluate(() => (window as any).__sent)
  const parts = page.getByTestId("start-plan-part")
  assert.equal(await parts.count(), 3)
  assert.match(await parts.nth(1).innerText(), /ScreenBig · High[\s\S]*Result: Screen works[\s\S]*Check: npm test[\s\S]*Starts after: Git/)
  assert.match(await parts.nth(0).innerText(), /Coordinator’s model[\s\S]*Starts right away/)

  // The provider stopped offering what the plan asks for: which part, which model and which effort.
  for (const [why, said] of [["effort", "“Screen” cannot start: Big no longer offers the effort “High”."], ["model", "“Screen” cannot start: the model Big is not available now."]]) {
    await page.evaluate(why => { Object.assign(window, { __refuse: "missions_plan_cannot_start", __current: { part: 1, why } }) }, why)
    await page.locator('[data-answer="yes"]').click()
    await page.getByRole("alert").filter({ hasText: said }).waitFor()
  }
  assert.equal(await page.getByText("raw words").count(), 0)
  await page.evaluate(() => { Object.assign(window, { __refuse: null, __current: undefined, __sent: [] }) })

  await page.locator('[data-answer="change"]').click()
  const rows = page.getByTestId("start-plan-choice")
  await rows.nth(0).getByTestId("start-plan-model").click()
  await page.getByRole("menuitemradio", { name: "Small" }).click()
  await rows.nth(0).getByTestId("start-plan-effort").click()
  await page.getByRole("option", { name: "High" }).click()
  await rows.nth(2).getByRole("checkbox", { name: "Notes" }).uncheck()
  await rows.nth(1).getByRole("checkbox", { name: "Git" }).uncheck()
  await rows.nth(1).getByTestId("start-plan-who").click().catch(() => {})
  await page.getByRole("option", { name: "Old helper" }).click()
  await page.evaluate(() => { (window as any).__refuse = "missions_plan_agent_gone" })
  await page.getByTestId("start-plan-dialog-confirm").click()
  await page.getByRole("alert").filter({ hasText: "cannot take this work any more" }).waitFor()
  await page.evaluate(() => { Object.assign(window, { __refuse: null, __left: [{ title: "Screen", error: "raw words" }] }) })
  await page.getByTestId("start-plan-dialog-confirm").click()
  await page.getByTestId("start-plan-dialog").waitFor({ state: "hidden" })
  await page.getByText("Did not start: Screen. The Coordinator was told why.").first().waitFor()
  assert.equal(await page.getByText("raw words").count(), 0)
  const body = { action: "start_plan", planId: "p".repeat(32), parts: [{ part: 0, model: "small", effort: "high", after: [] }, { part: 1, agent: "agent_1" }] }
  assert.deepEqual(await sent(), [body, body])
  // The same card once Start was pressed in another window: what was pressed there, by name.
  await page.evaluate(() => { (window as any).__cut() })
  await page.locator('[data-answer="change"]').waitFor({ state: "detached" })
  assert.equal(await parts.count(), 1)
  assert.match(await parts.nth(0).innerText(), /Git[\s\S]*Old hand/)
  await page.evaluate(() => { (window as any).__open() })
  await page.locator('[data-answer="no"]').click()
  await page.waitForFunction(() => (window as any).__sent.length === 3)
  assert.deepEqual((await sent()).at(-1), { action: "cancel_plan", planId: "p".repeat(32) })
  assert.deepEqual(errors.filter((line: string) => !line.includes("409")), [])
})

test("a start that got stuck can be dropped, and the card says only what is true of a refusal", async t => {
  const stuck = { ...plan as object, state: "starting", chosen: [0, 1].map(part => ({ part, model: null, effort: null, agent: null, agentTitle: null, after: [] })) }
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioStartPlanCard as Card} from '@/app/studio/_components/CodevalancheStudioStartPlanCard';
      window.__sent=[];window.__changed=0;
      window.fetch=async(url,init)=>{window.__sent.push(JSON.parse(init.body).action);return new Promise(done=>{window.__answer=(body,status)=>done(Response.json(body,{status}))})};
      createRoot(document.getElementById('root')).render(<Card workspaceId="w1" plan={${JSON.stringify(stuck)}} onChanged={()=>window.__changed++}/>);window.__ready=true;
    `,
  }), { viewport: { width: 520, height: 900 } })
  page.setDefaultTimeout(8_000)
  const drop = page.locator('[data-answer="no"]'), alert = page.getByRole("alert")
  const answer = async (sent: number, body: object, status: number) => {
    await page.waitForFunction(sent => (window as any).__sent.length === sent, sent)
    await page.evaluate(([body, status]) => (window as any).__answer(body, status), [body, status] as const)
  }
  assert.equal(await drop.count(), 1, "a stuck plan can be dropped")
  await page.locator('[data-answer="yes"]').click()
  await drop.waitFor({ state: "detached" })
  await answer(1, { ok: false, error: "missions_plan_cannot_start", message: "raw words" }, 409)
  await alert.filter({ hasText: "cannot start as it is" }).waitFor()
  assert.doesNotMatch(await alert.innerText(), /raw words|not available/)
  // The engine names the part and why: the card says both, in the app's language, never the engine's words.
  await page.locator('[data-answer="yes"]').click()
  await answer(2, { ok: false, error: "missions_plan_cannot_start", message: "raw words", current: { part: 1, why: "too_long" } }, 409)
  await alert.filter({ hasText: "“Screen” cannot start: its text is too long." }).waitFor()
  assert.match(await alert.innerText(), /nothing started/)
  assert.doesNotMatch(await alert.innerText(), /raw words/)
  await drop.click()
  await answer(3, { ok: false, error: "missions_store_failed" }, 409)
  await alert.filter({ hasText: "That did not work" }).waitFor()
  await drop.click()
  await answer(4, { ok: true }, 200)
  // The project was not read again here: the dropped plan is gone all the same.
  await page.getByTestId("start-plan").waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate(() => (window as any).__sent), ["start_plan", "start_plan", "cancel_plan", "cancel_plan"])
  assert.equal(await page.evaluate(() => (window as any).__changed), 4)
  assert.deepEqual(errors.filter((line: string) => !line.includes("409")), [])
})
