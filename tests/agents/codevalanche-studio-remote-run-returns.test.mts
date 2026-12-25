import assert from "node:assert/strict"
import test from "node:test"

import * as remoteRuns from "../../app/studio/_components/codevalancheStudioRemotePcRuns.ts"

const { adoptCodevalancheStudioRemoteRun, readCodevalancheStudioRemoteRun, sendCodevalancheStudioRemoteMessage } = remoteRuns
type Deps = remoteRuns.CodevalancheStudioRemoteRunDeps

async function settle(check: () => boolean) {
  for (let turn = 0; turn < 1_000 && !check(); turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

const APPROVAL = { approvalId: "ap_1", allowAlways: false, command: "npm test" }
const AWAY = { ok: false, error: "pc_not_connected" }

/** A PC that sleeps until `awake`; reading its catalog resumes what was let go, as the sidebar does. */
function pc(id: string) {
  const reads: string[] = []
  const state = { awake: false, ended: null as string | null, sendResult: AWAY as unknown }
  const client = {
    followRun: async (_pc: string, runId: string) => {
      reads.push(runId)
      if (!state.awake) return AWAY
      await new Promise<void>((resolve) => setImmediate(resolve))
      return { ok: true, runId, answer: "Half done.", approval: state.ended ? null : APPROVAL, question: null, ended: state.ended }
    },
    send: async () => state.sendResult,
  }
  const deps = { client, sleep: async () => {}, refreshCatalog: async () => {} } as unknown as Deps
  const catalogRead = async () => { await remoteRuns.resumeCodevalancheStudioRemoteRuns?.(deps, id) }
  const letGo = async (conversation: string) => {
    adoptCodevalancheStudioRemoteRun(deps, id, conversation, { prompt: "Run the tests", runId: `run_${conversation}`, placed: "chosen" as never })
    await settle(() => readCodevalancheStudioRemoteRun(id, conversation).note === "unreachable")
  }
  return { reads, state, deps, catalogRead, letGo }
}

test("a run let go while its PC was away shows again, with the approval it waits for, once the PC answers", async () => {
  const sleeper = pc("pc1")
  await sleeper.letGo("c1")
  await sleeper.catalogRead()
  assert.equal(readCodevalancheStudioRemoteRun("pc1", "c1").runId, null, "still away: the composer stays free")
  sleeper.state.awake = true
  await sleeper.catalogRead()
  const run = readCodevalancheStudioRemoteRun("pc1", "c1")
  assert.equal(run.runId, "run_c1")
  assert.equal(run.approval?.approvalId, "ap_1")
  assert.equal(run.prompt, "Run the tests")
  assert.equal(run.note, null)
  sleeper.state.ended = "finished"
  await settle(() => readCodevalancheStudioRemoteRun("pc1", "c1").runId === null)
  assert.equal(readCodevalancheStudioRemoteRun("pc1", "c1").runId, null, "it ends like any other run")
  const before = sleeper.reads.length
  await sleeper.catalogRead()
  assert.equal(sleeper.reads.length, before, "an ended run is not asked about again")
})

test("a message that starts a newer run replaces the one that was let go; a refused one does not", async () => {
  const sleeper = pc("pc2")
  await sleeper.letGo("c2")
  sleeper.state.sendResult = { ok: false, error: "pc_command_refused", commandId: "cmd_0123456789" }
  await sendCodevalancheStudioRemoteMessage(sleeper.deps, "pc2", "c2", "Next")
  sleeper.state.awake = true
  await sleeper.catalogRead()
  assert.equal(readCodevalancheStudioRemoteRun("pc2", "c2").runId, "run_c2")
  sleeper.state.ended = "finished"
  await settle(() => readCodevalancheStudioRemoteRun("pc2", "c2").runId === null)

  sleeper.state.awake = false
  sleeper.state.ended = null
  await sleeper.letGo("c3")
  sleeper.state.awake = true
  sleeper.state.sendResult = { ok: true, commandId: "cmd_0123456789", replayed: false, runId: "run_new" }
  await sendCodevalancheStudioRemoteMessage(sleeper.deps, "pc2", "c3", "Next")
  await sleeper.catalogRead()
  assert.equal(readCodevalancheStudioRemoteRun("pc2", "c3").runId, "run_new")
  sleeper.state.ended = "finished"
  await settle(() => readCodevalancheStudioRemoteRun("pc2", "c3").runId === null)
  assert.equal(sleeper.reads.filter((id) => id === "run_c3").length, 21, "only the reads made before it was let go")
})
