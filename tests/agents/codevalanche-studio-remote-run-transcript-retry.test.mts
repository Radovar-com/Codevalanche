import assert from "node:assert/strict"
import test from "node:test"
import {
  adoptCodevalancheStudioRemoteRun,
  readCodevalancheStudioRemoteRun,
  type CodevalancheStudioRemoteRunDeps,
} from "../../app/studio/_components/codevalancheStudioRemotePcRuns.ts"

async function settle(check: () => boolean) {
  for (let turn = 0; turn < 1_000 && !check(); turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** The run ended; whether the transcript that carries its answer could be read is `reads`. */
function start(conversationId: string, reads: () => boolean) {
  const seen: Array<{ prompt: string | null; answer: string }> = []
  let ended = 0
  const deps: CodevalancheStudioRemoteRunDeps = {
    client: { followRun: async () => { ended += 1; return { ok: true, answer: "All tests pass.", approval: null, question: null, ended: "finished" } } } as unknown as CodevalancheStudioRemoteRunDeps["client"],
    refreshCatalog: async () => reads(),
    sleep: async () => {
      const { prompt, answer } = readCodevalancheStudioRemoteRun("pc", conversationId)
      seen.push({ prompt, answer })
    },
  }
  adoptCodevalancheStudioRemoteRun(deps, "pc", conversationId, { prompt: "Run the tests", runId: `run-${conversationId}`, placed: "chosen" as never })
  return { seen, ended: () => ended }
}

test("the message and the answer stay on screen until the other PC's transcript has been read", async () => {
  let reads = 0
  const run = start("retry", () => { reads += 1; return reads > 2 })
  await settle(() => readCodevalancheStudioRemoteRun("pc", "retry").runId === null)
  assert.equal(reads, 3, "the failed read was tried again")
  assert.deepEqual(run.seen, Array(2).fill({ prompt: "Run the tests", answer: "All tests pass." }))
  assert.equal(readCodevalancheStudioRemoteRun("pc", "retry").prompt, null, "then the transcript shows them")
})

test("a transcript read at once is read once, and one that never comes gives the composer back", async () => {
  let reads = 0
  start("once", () => { reads += 1; return true })
  await settle(() => reads > 0 && readCodevalancheStudioRemoteRun("pc", "once").runId === null)
  assert.equal(reads, 1)
  start("never", () => false)
  await settle(() => readCodevalancheStudioRemoteRun("pc", "never").runId === null)
  assert.equal(readCodevalancheStudioRemoteRun("pc", "never").runId, null)
})
