// What became of a message sent into an EARLIER turn may still be asked, and its words shown. Everything else --
// sending, the transcript, the box -- belongs to the turn on screen, and another account, project or conversation
// is not even asked about.
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { sol02Receipt } from "../_helpers/sol02SteerRendererHarness.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")

const FIRST = { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "workspace_A", conversationId: "conversation_A", runId: "run_A",
  turnId: null, harnessId: "codex", driverId: "codex", accountKey: "account", modelId: "model_A" }
const NEWER = { ...FIRST, runId: "run_B", modelId: "model_B" }
const ATTEMPT = { runId: "run_A", messageId: "intent_A", message: "exact text" }

/** The words were sent into run_A without an answer; the page below is another launch over the same saved records. */
async function sentIntoFirst() {
  const records = new Map<string, any>(), asked: any[] = []
  const answers = { phase: "dispatching" as "dispatching" | "accepted" | "refused" }
  function launch(identity: typeof FIRST) {
    const page = { identity, box: "", rows: [] as string[], entries: [] as string[], settled: [] as string[], runtime: null as unknown as ReturnType<typeof createAgentChatSteerUiRuntime> }
    page.runtime = createAgentChatSteerUiRuntime({ storage: {
      async change(key, update) { const value = update(records.get(key) ?? null); records.set(key, structuredClone(value)); return structuredClone(value) },
      async read(key) { return records.get(key) ?? null },
      async page(namespace) { return { records: [...records.values()].filter(record => record.namespace === namespace), next: null } },
    }, fetchImpl: async (url, options) => {
      const body = JSON.parse(options!.body as string)
      asked.push({ run: /runs\/([^/]+)\//u.exec(String(url))![1], action: body.action })
      const receipt: any = sol02Receipt("run_A", "intent_A", "exact text", {})
      if (answers.phase !== "accepted") Object.assign(receipt, { phase: answers.phase, projection: "pending", native: null, refusal: answers.phase === "refused" ? "run_not_live" : null })
      return Response.json({ ok: answers.phase === "accepted", receipt })
    }, current: () => ({ identity: page.identity, conversationKey: "conversation", canUseRun: runId => runId === page.identity.runId,
      captureContent: () => ({ revision: "0", isContentCurrent: () => true }), readComposer: () => ({ agentPrompt: page.box, localEntries: [] }),
      project: entry => { page.entries.push(entry.body) }, changePrompt: prompt => { page.box = prompt }, keepUnconfirmed: attempt => { page.rows.push(attempt.message) },
      recordAcceptedSteer: ({ messageId }) => { page.settled.push(messageId) }, rememberPending() {}, forgetPending() {}, onUnknown() {},
    }) })
    return page
  }
  const first = launch(FIRST)
  first.box = ATTEMPT.message
  assert.equal(await first.runtime.submit(ATTEMPT), "indeterminate")
  asked.length = 0
  return { launch, asked, answers }
}

test("a newer turn: the older message is only looked up, under its own run, and its words are shown", async () => {
  const { launch, asked } = await sentIntoFirst(), page = launch(NEWER)
  page.box = "exact text"
  await page.runtime.recover()
  assert.deepEqual(asked, [{ run: "run_A", action: "reconcile" }])
  assert.deepEqual(page.rows, ["exact text"])
  assert.equal(await page.runtime.submit(ATTEMPT, { resend: true }), "indeterminate")
  assert.ok(asked.every(({ run, action }) => run === "run_A" && action === "reconcile"))
  assert.equal(page.box, "exact text")
})
test("a newer turn: a refusal is handed over once, by the first Send again", async () => {
  const { launch, answers } = await sentIntoFirst(), page = launch(NEWER), other = launch(NEWER)
  answers.phase = "refused"
  await page.runtime.recover(); await other.runtime.recover()
  assert.deepEqual([page.rows, other.rows], [["exact text"], ["exact text"]])
  assert.equal(await page.runtime.submit(ATTEMPT, { resend: true }), "refused")
  assert.equal(await page.runtime.submit(ATTEMPT, { resend: true }), "taken_over")
  // The record goes once nothing is owed for it: the other window must not make it anew.
  await page.runtime.recover()
  assert.equal(await other.runtime.submit(ATTEMPT, { resend: true }), "taken_over")
})
test("a newer turn: an acceptance settles the row and leaves the box alone", async () => {
  const { launch, asked, answers } = await sentIntoFirst(), page = launch(NEWER)
  answers.phase = "accepted"
  page.box = "exact text"
  await page.runtime.recover()
  assert.deepEqual([page.settled, page.rows, page.entries, page.box], [["intent_A"], [], [], "exact text"])
  await page.runtime.recover()
  assert.equal(asked.length, 1)
})
for (const field of ["authorityKey", "tenantId", "userId", "workspaceId", "conversationId", "accountKey", "harnessId", "driverId"] as const) {
  test(`a newer turn under another ${field}: nothing is asked, shown or handed over`, async () => {
    const { launch, asked, answers } = await sentIntoFirst(), elsewhere = { ...NEWER, [field]: "another" }
    answers.phase = "refused"
    const fresh = launch(elsewhere)
    await fresh.runtime.recover()
    assert.equal(await fresh.runtime.submit(ATTEMPT, { resend: true }), "indeterminate")
    assert.deepEqual([asked, fresh.rows, fresh.entries, fresh.box], [[], [], [], ""])
    // A page that already knows the message, and then moves on.
    const moved = launch(NEWER)
    await moved.runtime.recover()
    asked.length = 0
    moved.identity = elsewhere
    assert.equal(await moved.runtime.submit(ATTEMPT, { resend: true }), "indeterminate")
    assert.deepEqual(asked, [])
  })
}
