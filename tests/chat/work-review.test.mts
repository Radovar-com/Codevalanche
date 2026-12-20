import test from "node:test"
import assert from "node:assert/strict"
import { workChecks } from "../../app/studio/_components/workChecks.ts"
import type { CodevalancheAgentRunStep, CodevalancheAgentRunStepsSnapshot } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const step = (label: string, fields: Partial<CodevalancheAgentRunStep> = {}) =>
  ({ kind:"command", label, status:"done", exitCode:0, ...fields } as CodevalancheAgentRunStep)
const snapshot = (steps: CodevalancheAgentRunStep[]) =>
  ({ runId:"turn", settled:true, steps, totalStepCount:steps.length, omittedStepCount:0 } as CodevalancheAgentRunStepsSnapshot)

test("only direct test commands on the final matching turn count, and never their arguments", () => {
  const run = snapshot([step("echo npm test"), step("npm test || true"),step("pytest --key=secret"),
    step("npm test",{outputHidden:true}), step("cargo test",{kind:"tool"}), step("pytest",{exitCode:1}),
    step("go test",{status:"failed"}),step("node --test",{exitCode:null}),step("bun test",{background:"running"}),
    step("cargo test",{status:"stopped"})])
  assert.equal(workChecks("next",run),null)
  assert.equal(workChecks("turn",{...run,settled:false}),null)
  assert.deepEqual(workChecks("turn",{...run,omittedStepCount:1}), {incomplete:true, checks:[
    {runner:"pytest",outcome:"done"},{runner:"pytest",outcome:"failed"},{runner:"go test",outcome:"failed"},
    {runner:"node --test",outcome:"inconclusive"},{runner:"bun test",outcome:"inconclusive"},{runner:"cargo test",outcome:"inconclusive"},
  ]})
})

test("check work excludes informational, collection and dry-run invocations without dropping actual runs", () => {
  const ignored = ["node --test --help", "npm test -- --version", "pytest --collect-only", "pytest --co",
    "pnpm test -- --listTests", 'npm test -- "--help"', "cargo test --no-run", "cargo test -- --list",
    "npx playwright test --list", "yarn test --dry-run", "dotnet test --list-tests", "go test -list .",
    "cargo test -h", "pytest --fixtures", "npx vitest run --help", "npm test -- --showConfig", "pytest --collectonly"]
  const evidence = workChecks("turn", snapshot([...ignored.map(c=>step(c)),step("pytest tests/test_help.py"),
    step("cargo test --workspace"),step("node --test tests/one.mjs"),step("npm test -- --runInBand")]))
  assert.deepEqual(evidence?.checks.map(c=>c.runner),["pytest","cargo test","node --test","npm test"])
})

test("work review loads on demand, offers a draft only and leaves a busy editor intact", async t => {
  const record = snapshot([step("npm test --token=hidden"),step("cargo test",{exitCode:9})])
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons":CODEVALANCHE_ICON_STUB,
      "app/studio/_components/codevalancheAgentRunStepsStore":`
        exports.useCodevalancheAgentRunSteps = () => ({snapshot:${JSON.stringify(record)},loadState:"loaded"})
        exports.loadCodevalancheAgentRunSteps = id => window.reads.push(id)
      `,
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {WorkReview} from "@/app/studio/_components/WorkReview"
      import {appendWorkRequest} from "@/app/studio/_components/workChecks"
      window.reads=[]
      window.writes=0
      const prepare = request => {
        const editor = document.querySelector("textarea")
        return appendWorkRequest(editor, text => {editor.value=text; window.writes++}, request)
      }
      createRoot(document.getElementById("root")).render(<><textarea defaultValue="Ciornă"/><WorkReview runId="turn" paths={["src/main.tsx"]} prepare={prepare}/></>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{viewport:{width:390,height:720}})
  page.setDefaultTimeout(4500)
  const open=page.getByTestId("work-review-open")
  await open.waitFor()
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"reads")),[])
  await open.click()
  const dialog=page.getByTestId("work-review")
  await dialog.waitFor()
  const text=await dialog.innerText()
  assert.match(text,/src\/main.tsx/)
  assert.match(text,/Exited successfully/)
  assert.match(text,/Failed/)
  assert.doesNotMatch(text,/hidden/)
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"reads")),["turn"])
  const linux=dialog.getByRole("button",{name:"Linux",exact:true})
  const editor=page.locator("textarea")
  await editor.evaluate((e:HTMLTextAreaElement)=>{e.readOnly=true})
  await linux.click()
  await dialog.getByRole("alert").waitFor()
  assert.equal(await editor.inputValue(),"Ciornă")
  await editor.evaluate((e:HTMLTextAreaElement)=>{e.readOnly=false})
  await linux.click()
  await dialog.waitFor({state:"detached"})
  assert.match(await editor.inputValue(),/^Ciornă\n\nVerify .* on Linux\./)
  await open.click()
  await linux.click()
  await dialog.waitFor({state:"detached"})
  assert.equal(await page.evaluate(()=>Reflect.get(window,"writes")),1)
  assert.deepEqual(errors,[])
})

test("repair compares only selected, matching commands on a later reply in the same project and thread", async () => {
  const { compareChecks, priorChecks, rememberChecks, reviewCommands } = await import("../../app/studio/_components/workChecks.ts")
  const old = reviewCommands("turn",snapshot([step("pytest one",{id:"s",exitCode:1}),step("go test",{id:"t"})]))
  rememberChecks("A", {runId:"turn", at:200, steps:["s"]})
  assert.equal(priorChecks("B","new",210),null)
  assert.equal(priorChecks("A","turn",220),null)
  assert.equal(priorChecks("A","earlier",190),null)
  const ref = priorChecks("A","new",215)!
  const compare = (cmds: string[], incomplete=false) => compareChecks(old,ref.steps,
    reviewCommands("new",{...snapshot(cmds.map(c=>step(c))),runId:"new"}),incomplete)
  assert.deepEqual(compare(["pytest one"]), [{position:0,runner:"pytest",before:"failed",after:"done"}])
  for (const commands of [[],["pytest two"],["pytest one","pytest one"]])
    assert.equal(compare(commands)[0].after,"inconclusive")
  assert.equal(compare(["pytest one"],true)[0].after,"inconclusive")
})
