import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { checkEvidence } from "../../app/studio/_components/workProof.ts"
import type { CodevalancheAgentRunStep, CodevalancheAgentRunStepsSnapshot } from "../../lib/agent/codevalancheAgentRunSteps.ts"

const label = "node --test --test-reporter=tap send.test.mjs"
const proof = { current:true, createdAtMs:100, updatedAtMs:300, modifiedMs:120, removed:[], disabled:[] }
function report(failed: boolean, name = "double send") {
  return { lines:["TAP version 13", (failed ? "not " : "") + "ok 1 - " + name, "1..1", "# tests 1",
    "# pass " + Number(!failed), "# fail " + Number(failed), "# cancelled 0", "# skipped 0", "# todo 0"],
    omittedLineCount:0, omitted:"before" as const }
}
function snapshot(id: string, ...steps: Partial<CodevalancheAgentRunStep>[]) {
  return { runId:id, settled:true, steps:steps.map(s=>({id, kind:"command", label, status:"done", exitCode:0,
    startedAt:new Date(200).toISOString(), output:report(false), ...s})), omittedStepCount:0, totalStepCount:steps.length } as CodevalancheAgentRunStepsSnapshot
}
const failed = { status:"failed", exitCode:1, output:report(true) } as const
const before = snapshot("old",failed)
const after = snapshot("new",{})
const ref = { runId:"old", steps:["old"] }

test("a named failure must actually pass on a comparable version", () => {
  const check = (patch: Partial<CodevalancheAgentRunStep>) => checkEvidence(ref,before,"new",snapshot("new",patch),proof)[0]
  assert.equal(check({}).state,"passed")
  assert.equal(check({}).name,"double send")
  for (const patch of [
    {label:"node --test other"}, {output:null}, {output:report(false,"single send")},
    {output:{...report(false),lines:[...report(false).lines,"# fail 1"]}},
    {output:report(false,"double send # SKIP later")}, {output:{...report(false),omittedLineCount:1}},
    {startedAt:null}, {startedAt:new Date(120).toISOString()}, {outputHidden:true}, {background:"running" as const},
    {review:{} as CodevalancheAgentRunStep["review"]}, {exitCode:null},
  ]) assert.notEqual(check(patch).state,"passed")
  for (const old of [snapshot("old",{}),snapshot("old",{...failed,review:{} as CodevalancheAgentRunStep["review"]}),
    {...before, omittedStepCount:1}, snapshot("old",failed,{id:"two"})]) {
    assert.notEqual(checkEvidence(ref,old,"new",after,proof)[0].state,"passed")
  }
  for (const run of [snapshot("new",{},{}), snapshot("new",{},{kind:"file_edit"}), {...after,totalStepCount:3}]) {
    assert.notEqual(checkEvidence(ref,before,"new",run,proof)[0].state,"passed")
  }
  for (const version of [null, {...proof, current:false}, {...proof,removed:["send.test.mjs"]},
    {...proof,disabled:["send.test.mjs"]}, {...proof,modifiedMs:201}]) {
    assert.notEqual(checkEvidence(ref,before,"new",after,version)[0].state,"passed")
  }
})

test("the comparison survives a reload, refreshes after edits and refuses a different conversation", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons":CODEVALANCHE_ICON_STUB,
      "lib/codevalanche/session/codevalancheSessionStore":`
        exports.getCodevalancheSessionSnapshot = () => ({authorized:true,session:{tenantId:"test",userId:"local"}})
      `,
      "app/studio/_components/codevalancheAgentRunStepsStore":`
        const runs = ${JSON.stringify({old:before,new:after})}
        exports.useCodevalancheAgentRunSteps = id => ({nativeSettlement:runs[id],loadState:"loaded"})
        exports.loadCodevalancheAgentRunSteps = () => {}
      `,
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {WorkReview} from "@/app/studio/_components/WorkReview"
      import {dispatchCodevalancheStudioWorkspaceFilesChanged} from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
      window.changed = () => dispatchCodevalancheStudioWorkspaceFilesChanged("project")
      createRoot(document.getElementById("root")).render(<>{["old","new"].map((id,i)=>
        <WorkReview key={id} scope={JSON.stringify(["project","thread"])} runId={id}
          createdAt={new Date(10+i*100).toISOString()} paths={["send.mjs"]}
          prepare={text=>{window.draft=text;return true}} />)}</>)
      window.__ready=true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{viewport:{width:390,height:720}})
  page.setDefaultTimeout(6000)
  const open = page.getByTestId("work-review-open")
  let conversationId = "thread"
  let version: unknown = proof
  const requests: string[] = []
  await page.route("**/api/**",route => {
    const url = new URL(route.request().url())
    requests.push(url.pathname + url.search)
    if (url.pathname.endsWith("/runs/old")) {
      return route.fulfill({json:{ok:true,runId:"old",state:{runId:"old",workspace:{id:"project",conversationId}}}})
    }
    return route.fulfill({json:{ok:true,workspaceId:"project",runId:"new",proof:version}})
  })
  await open.first().click()
  await page.getByRole("checkbox").check()
  await page.getByTestId("repair-selected").click()
  assert.doesNotMatch(await page.evaluate(()=>Reflect.get(window,"draft")),/send|reporter/)
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/double send|reporter/)
  await page.reload()
  assert.deepEqual(requests,[])
  await open.last().click()
  const card = page.getByTestId("work-comparison")
  await card.locator('[data-state="passed"]').waitFor()
  assert.match(await card.innerText(),/double send/)
  assert.match(requests.at(-1)!,/project\/agent-turns\?runId=new&conversationId=thread&view=proof/)
  for (const [value,message] of [
    [{...proof,current:false}, "Files changed"],
    [{...proof,removed:["send.test.mjs"]}, "Possible test removal"],
    [{...proof,disabled:["send.test.mjs"]}, "Possible test deactivation"],
    [{...proof,removed:["../untrusted"]}, "The record is incomplete"],
  ] as const) {
    version = value
    await page.evaluate(()=>Reflect.get(window,"changed")())
    await card.getByText(message,{exact:false}).waitFor()
    assert.equal(await card.locator('[data-state="passed"]').count(),0)
    assert.doesNotMatch(await card.innerText(),/untrusted/)
  }
  await page.getByRole("checkbox").check()
  await page.getByTestId("repair-selected").click()
  assert.match(await page.evaluate(()=>JSON.stringify(localStorage)),/old/)
  conversationId = "different"
  await page.reload()
  await Promise.all([page.waitForResponse("**/runs/old"),open.last().click()])
  await page.getByTestId("work-review").waitFor()
  assert.equal(await card.count(),0)
  assert.deepEqual(errors,[])
})
