import assert from "node:assert/strict"
import test from "node:test"
import {
  adoptCodevalancheStudioRemoteRun,
  readCodevalancheStudioRemoteRun,
  type CodevalancheStudioRemoteRunDeps,
} from "../../app/studio/_components/codevalancheStudioRemotePcRuns.ts"

// The follow lets go after twenty failed reads in a row.
const MAX_FAILURES = 20

async function settle(check: () => boolean) {
  for (let turn = 0; turn < 1_000 && !check(); turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

function deps(followRun: () => Promise<unknown>, pauses: number[]): CodevalancheStudioRemoteRunDeps {
  return {
    client: { followRun } as unknown as CodevalancheStudioRemoteRunDeps["client"],
    refreshCatalog: async () => {},
    sleep: async (ms) => { pauses.push(ms) },
  }
}

test("a PC that never answers is let go after the failure limit, with one plain note and the composer back", async () => {
  const pauses: number[] = []
  let reads = 0
  adoptCodevalancheStudioRemoteRun(deps(async () => { reads += 1; return { ok: false, error: "pc_unreachable" } }, pauses), "pc", "c1", {
    prompt: "Run the tests", runId: "r1", placed: "chosen" as never,
  })
  await settle(() => readCodevalancheStudioRemoteRun("pc", "c1").note !== null)
  const run = readCodevalancheStudioRemoteRun("pc", "c1")
  assert.equal(run.note, "unreachable")
  assert.equal(run.runId, null, "the composer is free again")
  assert.equal(reads, MAX_FAILURES + 1)
  assert.equal(pauses.length, MAX_FAILURES)
  assert.ok(pauses.every((ms) => ms <= 30_000))
  const waited = pauses.reduce((sum, ms) => sum + ms, 0)
  assert.ok(waited >= 5 * 60_000 && waited <= 10 * 60_000, `waited ${waited} ms before letting go`)
})

test("one answer in between starts the count again", async () => {
  const pauses: number[] = []
  let reads = 0
  const answers = async () => {
    reads += 1
    if (reads === MAX_FAILURES) return { ok: true, answer: "working", approval: null, question: null, ended: null }
    if (reads === MAX_FAILURES + 5) return { ok: true, answer: "done", approval: null, question: null, ended: "finished" }
    return { ok: false, error: "pc_unreachable" }
  }
  adoptCodevalancheStudioRemoteRun(deps(answers, pauses), "pc", "c2", { prompt: "Fix it", runId: "r2", placed: "chosen" as never })
  await settle(() => reads >= MAX_FAILURES + 5)
  await settle(() => readCodevalancheStudioRemoteRun("pc", "c2").runId === null)
  const run = readCodevalancheStudioRemoteRun("pc", "c2")
  assert.equal(run.note, null, "the run ended normally, not as unreachable")
  assert.equal(run.runId, null)
})
