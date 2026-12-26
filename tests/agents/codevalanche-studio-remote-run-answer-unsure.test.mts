import assert from "node:assert/strict"
import test from "node:test"

import {
  adoptCodevalancheStudioRemoteRun,
  answerCodevalancheStudioRemoteApproval,
  answerCodevalancheStudioRemoteQuestion,
  readCodevalancheStudioRemoteRun,
  stopCodevalancheStudioRemoteRun,
  type CodevalancheStudioRemoteRunDeps,
} from "../../app/studio/_components/codevalancheStudioRemotePcRuns.ts"

async function settle(check: () => boolean) {
  for (let turn = 0; turn < 1_000 && !check(); turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

const APPROVAL = { approvalId: "ap_1", allowAlways: false }
const QUESTION = { requestId: "q_1", questions: [] }

/** A followed run that waits for an approval and a question; every answer to it gets `result`. */
async function waitingRun(conversation: string, result: unknown) {
  const views: ((view: unknown) => void)[] = []
  const show = (view: object) => views.shift()?.({ ok: true, runId: "run_1", answer: "", approval: null, question: null, ended: null, ...view })
  const deps = {
    client: {
      followRun: () => new Promise((resolve) => views.push(resolve)),
      stop: async () => result, answerApproval: async () => result, answerQuestion: async () => result,
    },
    refreshCatalog: async () => {},
  } as unknown as CodevalancheStudioRemoteRunDeps
  adoptCodevalancheStudioRemoteRun(deps, "pc", conversation, { prompt: "p", runId: "run_1", placed: "chosen" as never })
  show({ approval: APPROVAL, question: QUESTION })
  const run = () => readCodevalancheStudioRemoteRun("pc", conversation)
  await settle(() => run().approval !== null && views.length > 0)
  return { deps, run, show }
}

const UNSENT = { ok: false, error: "pc_command_unsent", commandId: "cmd_0123456789" }
const REFUSED = { ok: false, error: "pc_command_refused", commandId: "cmd_0123456789" }
const AWAY = { ok: false, error: "pc_not_connected" }

test("a Stop or an answer whose fate is unknown never says that nothing was sent", async () => {
  const { deps, run, show } = await waitingRun("unsure", UNSENT)
  await stopCodevalancheStudioRemoteRun(deps, "pc", "unsure")
  assert.equal(run().note, "stopUnsure")
  await answerCodevalancheStudioRemoteQuestion(deps, "pc", "unsure", "q_1", {})
  assert.equal(run().note, "unsure")
  await answerCodevalancheStudioRemoteApproval(deps, "pc", "unsure", "ap_1", "allowOnce")
  assert.equal(run().note, "unsure")
  assert.equal(run().approval?.approvalId, "ap_1", "it can be answered again")
  // It had arrived: the run goes on, and the doubt with it.
  show({})
  await settle(() => run().approval === null)
  assert.equal(run().note, null)
})

test("a refused answer says it was refused, and one that could not leave says nothing was sent", async () => {
  const refused = await waitingRun("refused", REFUSED)
  await answerCodevalancheStudioRemoteApproval(refused.deps, "pc", "refused", "ap_1", "allowOnce")
  assert.equal(refused.run().note, "refused")
  await answerCodevalancheStudioRemoteQuestion(refused.deps, "pc", "refused", "q_1", {})
  assert.equal(refused.run().note, "refused")
  const away = await waitingRun("away", AWAY)
  await answerCodevalancheStudioRemoteApproval(away.deps, "pc", "away", "ap_1", "deny")
  assert.equal(away.run().note, "notSent")
})

test("an answer that comes back after its run ended leaves the conversation as it is", async () => {
  let release: (value: unknown) => void = () => {}
  const { deps, run, show } = await waitingRun("late", UNSENT)
  ;(deps.client as { answerApproval: unknown }).answerApproval = () => new Promise((resolve) => { release = resolve })
  const answering = answerCodevalancheStudioRemoteApproval(deps, "pc", "late", "ap_1", "allowOnce")
  show({ ended: "finished" })
  await settle(() => run().runId === null)
  release(UNSENT)
  await answering
  assert.equal(run().note, null)
})

test("a request that took the place of the one the person saw is not answered with the same click", async () => {
  const { deps, run, show } = await waitingRun("replaced", { ok: true })
  const sent: string[] = []
  Object.assign(deps.client, {
    answerApproval: async (_pc: string, _run: string, id: string) => { sent.push(id); return { ok: true } },
    answerQuestion: async (_pc: string, _run: string, id: string) => { sent.push(id); return { ok: true } },
  })
  show({ approval: { ...APPROVAL, approvalId: "ap_2" }, question: { ...QUESTION, requestId: "q_2" } })
  await settle(() => run().approval?.approvalId === "ap_2")
  await answerCodevalancheStudioRemoteApproval(deps, "pc", "replaced", "ap_1", "allowOnce")
  await answerCodevalancheStudioRemoteQuestion(deps, "pc", "replaced", "q_1", {})
  assert.deepEqual(sent, [])
  assert.equal(run().approval?.approvalId, "ap_2")
})
