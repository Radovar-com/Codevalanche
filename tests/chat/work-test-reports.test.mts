import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { checkEvidence } from "../../app/studio/_components/workProof.ts"
import type { TurnProof } from "../../app/studio/_components/agentTurnJournalClient.ts"
import type { CodevalancheAgentRunStepsSnapshot } from "../../lib/agent/codevalancheAgentRunSteps.ts"

const proof = { current:true, createdAtMs:10, modifiedMs:20, updatedAtMs:40, removed:[], disabled:[] }
const cargo = "cargo test --lib -- --test-threads=1"
const node = "node --test --test-reporter=tap"
const failed = ["running 2 tests", "test double_send ... FAILED", "test one_send ... ok", "", "failures:",
  "    double_send", "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"]
const passed = ["running 2 tests", "test one_send ... ok", "test double_send ... ok",
  "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"]

function run(label: string, runId: string, lines: string[], exitCode: number) {
  const step = {id:"cmd", kind:"command", label, exitCode, status:exitCode ? "failed" : "done",
    startedAt:new Date(30).toISOString(), output:{lines,omittedLineCount:0,omitted:"before"}}
  return {runId,settled:true,steps:[step],omittedStepCount:0,totalStepCount:1} as CodevalancheAgentRunStepsSnapshot
}

function compare(label: string, before: string[], after: string[], version: TurnProof = proof) {
  return checkEvidence({runId:"old",steps:["cmd"]},run(label,"old",before,label.startsWith("cargo test") ? 101 : 1),
    "new",run(label,"new",after,0),version)[0]
}

test("libtest requires a single complete result with all named tests and no filters", () => {
  const result = compare(cargo,failed,passed)
  assert.equal(result.state,"passed")
  assert.equal(result.name,"double_send")
  for (const label of ["cargo test double_send", cargo+" --skip hidden", cargo+" --ignored", cargo+" --exact"]) {
    assert.notEqual(compare(label,failed,passed).state,"passed")
  }
  for (const lines of [
    [], passed.slice(0,-1), [...passed,...passed], [passed[0],passed[1],passed[1],passed[3]],
    passed.map(s=>s.replace("0 filtered","1 filtered")), passed.map(s=>s.replace("0 ignored","1 ignored")),
    passed.map(s=>s.replace("double_send","different")), passed.map(s=>s.replace("double_send ... ok","double_send ... ignored")),
    passed.map(s=>s.replace("2 passed","3 passed")), [...passed,"error: test failed"],
  ]) {
    assert.notEqual(compare(cargo,failed,lines).state,"passed")
    assert.notEqual(compare(cargo,lines,passed).state,"passed")
  }
  assert.notEqual(compare(cargo,failed.map(s=>s.replace("0 filtered","1 filtered")),passed).state,"passed")
})

test("focus, skips, TODO and absent results cannot produce a positive comparison, unlike a move", () => {
  const report = (bad: boolean) => ["TAP version 13", (bad ? "not " : "") + "ok 1 - send", "1..1",
    "# tests 1", "# pass " + Number(!bad), "# fail " + Number(bad), "# cancelled 0", "# skipped 0", "# todo 0"]
  const good = report(false)
  const detail = {path:"b.test.ts",line:2,name:"send"}
  const check = (v: TurnProof) => compare(node,report(true),good,v).state
  assert.equal(check({...proof,details:[{...detail,kind:"moved",fromPath:"a.test.ts",fromLine:1}]}),"passed")
  for (const kind of ["focused","removed","disabled"] as const) {
    assert.notEqual(check({...proof,details:[{...detail,kind}]}),"passed")
  }
  assert.notEqual(check({...proof,omitted:1}),"passed")
  for (const marker of ["# SKIP","# TODO"]) {
    assert.notEqual(compare(node,report(true),good.map(s=>s.replace(" - send"," - send "+marker))).state,"passed")
  }
  for (const label of ["node --test --test-only","node --test --test-name-pattern=send","node --test --test-skip-pattern=other"]) {
    assert.notEqual(compare(label,report(true),good).state,"passed")
  }
  assert.notEqual(compare(node,report(true),good.slice(0,-1)).state,"passed")
  assert.notEqual(compare(node,report(true),[...good,"# 'only' and 'runOnly' require the --test-only command-line option."]).state,"passed")
})

test("review shows test locations on demand and distinguishes a valid move from a restricted run", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons":CODEVALANCHE_ICON_STUB,
      "app/studio/_components/codevalancheAgentRunStepsStore":`
        const runs = ${JSON.stringify({old:run(cargo,"old",failed,101),new:run(cargo,"new",passed,0)})}
        exports.useCodevalancheAgentRunSteps = id => ({nativeSettlement:runs[id],loadState:"loaded"})
        exports.loadCodevalancheAgentRunSteps = () => {}
      `,
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {WorkReview} from "@/app/studio/_components/WorkReview"
      import {rememberChecks} from "@/app/studio/_components/workChecks"
      import {selectionScope} from "@/app/studio/_components/workCheckHistory"
      const scope = JSON.stringify(["project","thread"])
      window.previous = () => rememberChecks(selectionScope(scope), {runId:"old", steps:["cmd"], at:1})
      createRoot(document.getElementById("root")).render(
        <WorkReview scope={scope} runId="new" paths={["b/check.rs"]} prepare={()=>false}
          createdAt={new Date(10).toISOString()} />)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{viewport:{width:390,height:720}})
  page.setDefaultTimeout(5000)
  const place = {name:"double_send", path:"b/check.rs", line:4}
  const move = {...place,kind:"moved",fromPath:"a/check.rs",fromLine:2}
  let version: unknown = {...proof,details:[move,{...place,kind:"focused"},
    {...place,kind:"disabled",name:"cancel"},{...place,kind:"removed",name:"transfer"}]}
  let reads = 0
  await page.route("**/api/**",route => {
    reads++
    return route.fulfill({json:{ok:true,workspaceId:"project",runId:"new",proof:version}})
  })
  const open = page.getByTestId("work-review-open")
  const card = page.getByTestId("work-comparison")
  await open.click()
  assert.equal(reads,0)
  await page.getByTestId("work-test-changes").click()
  await card.getByText("Possible test move").waitFor()
  const text = await card.innerText()
  for (const value of ["Possible test removal","Possible test deactivation","Test selection with only",
    "a/check.rs:2 → b/check.rs:4","transfer","cancel","double_send"]) assert.ok(text.includes(value),text)
  assert.equal(await card.getByTestId("work-evidence").count(),0)
  await page.keyboard.press("Escape")
  await card.waitFor({state:"detached"})
  version = {...proof,details:[move]}
  await page.evaluate(()=>Reflect.get(window,"previous")())
  await open.click()
  await card.locator('[data-state="passed"]').waitFor()
  assert.match(await card.innerText(),/libtest reports/)
  assert.doesNotMatch(await card.innerText(),/TAP reports/)
  for (const details of [[{...place,kind:"focused"}],[{...move,fromPath:"../untrusted"}],null]) {
    version = details ? {...proof,details} : null
    await card.getByRole("button").click()
    await card.locator('[data-state="unconfirmed"]').waitFor()
    assert.doesNotMatch(await card.innerText(),/untrusted|libtest reports/)
  }
  assert.deepEqual(errors,[])
})
