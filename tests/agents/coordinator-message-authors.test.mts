import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// F03 (23 Dec 2026): in an agent's thread every message says whose it is: the task and the instructions are the
// Coordinator's, the note left on the task and the direct message are the owner's, a start again is the app's.

const engine = ["text.rs", "text/followup.rs"].map(file => readFileSync(new URL(`../../desktop/native/rust/codevalanche-missions/src/${file}`, import.meta.url), "utf8")).join("\n")
/** The engine's own sentence, as it is written there. */
const words = (name: string) => new RegExp(`pub const ${name}: &str = "((?:[^"\\\\]|\\\\[\\s\\S])*)"`, "u").exec(engine)![1]!.replace(/\\\r?\n\s*/gu, "")

test("each message in an agent's thread names its real author", async t => {
  const waiting = "missions-queued:7"
  const rows = [
    ["task", "Fix the login screen.\n\nExpected result: Login works\n\nHow it will be checked: npm test", "run_missions_a"],
    ["instruction", "Use the blue one.", "run_missions_b"],
    ["note", "The title cannot be read.", "run_missions_c"],
    ["both", "Use blue.\n\nAnd bigger.", "run_missions_d"],
    ["direct", "Also check the dark theme.", "run_owner_1"],
    ["again", words("RESTART_PROMPT"), "run_missions_e"],
    ["limit", `${words("LIMIT_RESUME_PROMPT")}\n\nNew message(s) from the project's owner and its coordinator:\n\nMessage:\nUse blue.\n\nFrom the owner:\nAnd bigger.`, "run_missions_f"],
    ["pause", words("PAUSE_RESUME_PROMPT"), "run_missions_g"],
  ]
  const removed = readFileSync(new URL("../../desktop/native/rust/codevalanche-missions/src/data/agent_text/memory_withdrawn.txt", import.meta.url), "utf8")
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {useCodevalancheStudioFromCoordinatorRow as useRow} from '@/app/studio/_components/CodevalancheStudioFromCoordinator';
      window.fetch=async()=>Response.json({ok:true});
      const Row=p=>{const r=useRow({role:'user',conversationId:'chat-a',...p});return <div data-case={p.name}>{r?.replace ?? <p data-testid="bubble">{p.body}</p>}{r?.after}</div>};
      const task={assignmentId:'a1',assignmentRevision:3,conversationId:'chat-a',title:'Login',state:'working',instructions:'Fix the login screen.\\n\\nExpected result: Login works\\n\\nHow it will be checked: npm test',
        requestId:'latest', requestOrigins:[{run:'run_missions_a',requestId:'first'},{run:'run_missions_b',requestId:'middle'},
          {row:'missions-queued:6',requestId:'later'},{row:'missions-delivered:run_missions_b:44',requestId:'steered'}],
        ownerWords:[{row:'${waiting}',run:null,mixed:false},{row:'missions-queued:4',run:'run_missions_d',mixed:true},{row:'missions-queued:3',run:'run_missions_c',mixed:false}]};
      createRoot(document.getElementById('root')).render(<div style={{width:720,padding:16,display:'grid',gap:12}}><Context.Provider value={{workspaceId:'w',workspaceName:'Shop',conversationId:'coord',overview:{tasks:[task,{assignmentId:"a2",conversationId:"chat-b",title:"Risks"}],messageReceipts:[{requestId:"middle",received:1,total:2,recipients:[{agentId:"a1",state:"received"},{agentId:"a2",state:"queued"}]}]},openThread(...args){window.destination=args},refresh(){}}}>
        {${JSON.stringify(rows)}.map(([name,body,runId])=><Row key={name} name={name} body={body} runId={runId}/>)}
        <Row conversationId="coord" name="correction" body="The new figure." runId="middle"/>
        <Row conversationId="coord" name="another" body="The next request." runId="next"/>
        <Row name="steer" id="message:missions-delivered:run_missions_b:44" runId="run_missions_b" body="Make it smaller."/>
        <Row name="unknown" id="message:missions-delivered:run_missions_b:45" runId="run_missions_b" body="Again."/>
        <Row name="noteWaits" id="message:${waiting}" body="Smaller, please."/><Row name="instructionWaits" id="message:missions-queued:6" body="Then stop."/>
        {${JSON.stringify([`${words("MEMORY_REPLACED")}\n\nWrite in French.`, removed])}.map((body,at)=><Row key={at} name={"rules"+at} id={"message:missions-delivered:run_a:"+at} body={body}/>)}
      </Context.Provider></div>);window.__ready=true;`,
  }, { viewport: { width: 800, height: 1000 } })
  page.setDefaultTimeout(8_000)
  const at = (name: string) => page.locator(`[data-case="${name}"]`)
  await at("task").getByTestId("coordinator-task-hero").waitFor()
  const receipt = at("correction").getByTestId("request-receipt")
  assert.equal(await receipt.count(), 1)
  assert.equal((await receipt.innerText()).replace(/\s+/gu, " "), "Received 1/2")
  assert.equal(await at("another").getByTestId("request-receipt").count(),0)
  await receipt.click()
  const details = page.getByTestId("request-recipients")
  await details.waitFor()
  assert.match(await details.innerText(), /Login[\s\S]*Received/)
  assert.match(await details.innerText(), /Risks[\s\S]*Queued/)
  await page.keyboard.press("Escape")
  const task = await at("task").innerText()
  assert.match(task, /Result: Login works[\s\S]*Check: npm test/)
  assert.doesNotMatch(task, /How it will be checked/, "the agent's own English labels are said in the owner's words")
  const from = (name: string) => at(name).locator('[data-slot="from-box"] header').innerText()
  for (const [name, id] of Object.entries({task: "first", instruction: "middle", instructionWaits: "later", steer: "steered"})) {
    const link = at(name).getByTestId("origin-request")
    assert.equal(await link.count(), 1, name)
    await link.press("Enter")
    assert.deepEqual(await page.evaluate(() => (window as any).destination), ["coord", "owner-run:" + id])
  }
  for (const name of ["unknown", "direct", "note", "both", "rules0"]) assert.equal(await at(name).getByTestId("origin-request").count(), 0, name)
  assert.match(await from("instruction"), /^From Coordinator/)
  assert.equal(await from("note"), "From you, in the project")
  assert.equal(await from("both"), "From you and the Coordinator")
  assert.equal(await from("noteWaits"), "From you, in the project · for its next turn")
  assert.match(await from("instructionWaits"), /^From Coordinator · /)
  assert.equal(await at("direct").getByTestId("bubble").innerText(), "Also check the dark theme.")

  // The project's current rules, sent by the owner to an agent at work: one line, not the Coordinator's message.
  for (const name of ["rules0", "rules1"]) assert.equal((await at(name).innerText()).trim(), "You sent it the project's current instructions and rules")

  // The app's own start: a line in the owner's language, never a message; what went with it stays, without the headings.
  for (const name of ["again", "pause"]) {
    assert.equal(await at(name).getByTestId("app-started-again").count(), 1, name)
    assert.equal(await at(name).locator('[data-slot="from-box"]').count(), 0, name)
    assert.doesNotMatch(await at(name).innerText(), /check what you already did/)
  }
  assert.equal(await at("limit").getByTestId("app-started-again").count(), 1)
  assert.match(await at("limit").locator('[data-slot="from-box-body"]').innerText(), /^Use blue\.\s+And bigger\.$/)
  if (getEnvironment().CODEVALANCHE_AUTHORS_PICTURE) await page.screenshot({ path: getEnvironment().CODEVALANCHE_AUTHORS_PICTURE })
  assert.deepEqual(errors, [])
})
