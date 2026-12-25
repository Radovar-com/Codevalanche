// Who keeps the PC awake, and who lets it sleep again (contract CF18-power).
// The real projection, read fence and shared claim owner run here; only the
// publish call to the shell is recorded.
import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheDesktopPowerClaimInput } from "../../lib/desktop/codevalancheDesktopPowerActivity.ts"
import {
  buildCodevalancheDesktopAutomationPowerClaims,
  createCodevalancheDesktopPowerClaimPublisher,
  createCodevalancheDesktopPowerReadGeneration,
} from "../../lib/desktop/codevalancheDesktopPowerSources.ts"

const AGENT = { kind: "agent_run", workId: "run_1" } as const
const AUTOMATION = { kind: "automation_run", workId: "automation:run_2" } as const

function owner() {
  const published: CodevalancheDesktopPowerClaimInput[][] = []
  const publisher = createCodevalancheDesktopPowerClaimPublisher(claims => { published.push([...claims]) })
  return { publisher, published, last: () => published.at(-1) }
}

test("only an automation that is running, by its exact run, claims the PC", () => {
  assert.deepEqual(buildCodevalancheDesktopAutomationPowerClaims([]), [])
  assert.deepEqual(buildCodevalancheDesktopAutomationPowerClaims([
    { running: false, runningRunId: null },
    { running: false, runningRunId: "run_finished" },
    { running: true, runningRunId: null },
    { running: true, runningRunId: "   " },
    { running: "yes" as unknown as boolean, runningRunId: "run_untrusted" },
    { running: true, runningRunId: " run_2 " },
  ]), [AUTOMATION], "a schedule, a finished run or a run without an id is not work")
})

test("one run listed twice is one claim; two runs are two", () => {
  assert.deepEqual(buildCodevalancheDesktopAutomationPowerClaims([
    { running: true, runningRunId: "a" }, { running: true, runningRunId: "a" }, { running: true, runningRunId: "b" },
  ]), [{ kind: "automation_run", workId: "automation:a" }, { kind: "automation_run", workId: "automation:b" }])
})

test("one source ending never retracts another source's claim; the last one lets the PC sleep", () => {
  const { publisher, last } = owner()
  const releaseAgent = publisher.retain(AGENT)
  const releaseAutomation = publisher.retain(AUTOMATION)
  assert.deepEqual(last(), [AGENT, AUTOMATION], "each publish carries the whole owner's set")
  releaseAgent()
  assert.deepEqual(last(), [AUTOMATION])
  releaseAutomation()
  assert.deepEqual(last(), [], "an empty list is published, not silence")
  assert.deepEqual(publisher.snapshot(), [])
})

test("two surfaces holding the same run keep it until both let go", () => {
  const { publisher, last } = owner()
  const first = publisher.retain(AGENT)
  const second = publisher.retain({ kind: "agent_run", workId: "  run_1  " })
  assert.deepEqual(last(), [AGENT], "the same run is one claim")
  first()
  assert.deepEqual(last(), [AGENT])
  second()
  assert.deepEqual(last(), [])
})

test("an error path plus unmount releases once: no leak, no other holder's claim taken", () => {
  const { publisher, published, last } = owner()
  const failed = publisher.retain(AGENT)
  const other = publisher.retain(AGENT)
  failed()
  const afterFirst = published.length
  failed()
  failed()
  assert.equal(published.length, afterFirst, "a repeated release says nothing")
  assert.deepEqual(last(), [AGENT], "the other surface still holds the run")
  other()
  assert.deepEqual(last(), [])
  failed()
  const again = publisher.retain(AGENT)
  failed()
  assert.deepEqual(last(), [AGENT], "a stale release cannot drop a later claim")
  again()
  assert.deepEqual(last(), [])
})

test("the same id under two kinds is two pieces of work", () => {
  const { publisher, last } = owner()
  const agent = publisher.retain({ kind: "agent_run", workId: "same" })
  publisher.retain({ kind: "automation_run", workId: "same" })
  agent()
  assert.deepEqual(last(), [{ kind: "automation_run", workId: "same" }])
})

test("work without an id holds nothing and publishes nothing", () => {
  const { publisher, published } = owner()
  publisher.retain({ kind: "agent_run", workId: "  " })()
  assert.deepEqual(published, [])
})

test("an older read, or one from before sleep, cannot bring back a retired claim", () => {
  const reads = createCodevalancheDesktopPowerReadGeneration()
  const older = reads.issue()
  assert.equal(reads.isCurrent(older), true)
  const newer = reads.issue()
  assert.equal(reads.isCurrent(older), false, "the answers may arrive out of order")
  assert.equal(reads.isCurrent(newer), true)
  reads.invalidate()
  assert.equal(reads.isCurrent(newer), false)
  assert.equal(reads.isCurrent(reads.issue()), true)
})
