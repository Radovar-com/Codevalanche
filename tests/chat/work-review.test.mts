import test from "node:test"
import assert from "node:assert/strict"
import { workChecks } from "../../app/studio/_components/workChecks.ts"
import type { CodevalancheAgentRunStep, CodevalancheAgentRunStepsSnapshot } from "../../lib/agent/codevalancheAgentRunSteps.ts"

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
