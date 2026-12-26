// One message is sent, or asked about again, by one window at a time, and only the window that saves its refusal
// queues the words: with the first answer lost, or its record already cleaned up, a second window adds nothing.
// Another window's wait never holds a first send or any other message.
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { sol02Receipt } from "../_helpers/sol02SteerRendererHarness.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")

const FIRST = { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "workspace_A", conversationId: "conversation_A", runId: "run_A",
  turnId: null, harnessId: "codex", driverId: "codex", accountKey: "account", modelId: "model_A" }
const message = (id: string) => ({ runId: "run_A", messageId: id, message: `words of ${id}` })
const WORDS = message("intent_A"), OTHER = message("intent_B")
const CASE = { timeout: 10_000 }

/** Windows over the same saved records and the same engine. */
function app(t: TestContext) {
  const records = new Map<string, any>(), asked: string[] = [], waiting: Array<{ matches: string; done: () => void }> = []
  const engine = { phase: "dispatching" as "dispatching" | "accepted" | "refused", asked,
    /** The requests that get no answer until the case drops them. */
    hangs: new Set<string>(), drop: [] as Array<() => void>, answer: [] as Array<() => void>, full: false, blocked: false,
    seen: (matches: string) => asked.includes(matches) ? Promise.resolve() : new Promise<void>(done => { waiting.push({ matches, done }) }) }
  function open(revision = "0") {
    const page = { identity: { ...FIRST }, rows: [] as string[], runtime: null as unknown as ReturnType<typeof createAgentChatSteerUiRuntime> }
    page.runtime = createAgentChatSteerUiRuntime({ storage: {
      async change(key, update) { if (engine.full) throw Error("disk full"); const value = update(records.get(key) ?? null); records.set(key, structuredClone(value)); return structuredClone(value) },
      async read(key) { if (engine.blocked) throw Error("storage blocked"); return structuredClone(records.get(key) ?? null) },
      async page(namespace) { return { records: [...records.values()].filter(record => record.namespace === namespace), next: null } },
      async remove(key) { records.delete(key) },
    }, fetchImpl: async (_url, options) => {
      const body = JSON.parse(options!.body as string), name = `${body.action} ${body.messageId}`
      const receipt: any = sol02Receipt("run_A", body.messageId, body.message, {})
      asked.push(name)
      for (const wait of waiting) if (wait.matches === name) wait.done()
      if (engine.hangs.delete(name)) await new Promise<void>((done, lost) => { engine.answer.push(done); engine.drop.push(() => lost(Error("no answer"))) })
      if (engine.phase !== "accepted") Object.assign(receipt, { phase: engine.phase, projection: "pending", native: null, refusal: engine.phase === "refused" ? "run_not_live" : null })
      return Response.json({ ok: engine.phase === "accepted", receipt })
    }, current: () => ({ identity: page.identity, conversationKey: "conversation", canUseRun: runId => runId === page.identity.runId,
      captureContent: () => ({ revision, isContentCurrent: () => true }), readComposer: () => ({ agentPrompt: "", localEntries: [] }),
      project() {}, changePrompt() {}, keepUnconfirmed: attempt => { page.rows.push(attempt.message) }, recordAcceptedSteer() {}, rememberPending() {}, forgetPending() {}, onUnknown() {},
    }) })
    t.after(() => { page.runtime.dispose(); for (const drop of engine.drop) drop() })
    return page
  }
  return { engine, open, records }
}
const again = { resend: true }
/** A message is hashed on another thread, which a busy machine may start late. */
let hashing = 0
const digest = crypto.subtle.digest.bind(crypto.subtle)
crypto.subtle.digest = async (...input) => { hashing++; try { return await digest(...input) } finally { hashing-- } }
/** Lets everything that can go on do so. */
const settle = async () => { for (let turn = 0; turn < 50; turn = hashing ? 0 : turn + 1) await new Promise(done => setImmediate(done)) }

for (const early of [true, false]) test(`the first answer is lost and Send again is pressed in a second window, the refusal ${early ? "there from the start" : "known later"}: queued once`, CASE, async t => {
  const { engine, open } = app(t), first = open(), second = open("1")
  engine.hangs.add("deliver intent_A")
  if (early) engine.phase = "refused"
  const sent = first.runtime.submit(WORDS)
  await engine.seen("deliver intent_A")
  await second.runtime.recover()
  assert.deepEqual(second.rows, [WORDS.message])
  engine.phase = "refused"
  const clicked = [second.runtime.submit(WORDS, again), second.runtime.submit(WORDS, again)]
  await settle()
  engine.drop[0]()
  assert.deepEqual([await sent, ...await Promise.all(clicked)].sort(), ["refused", "taken_over", "taken_over"])
})
test("a window in a newer turn queued the words and cleaned up: a window still in the old turn adds nothing", CASE, async t => {
  const { engine, open, records } = app(t), first = open(), second = open("1")
  assert.equal(await first.runtime.submit(WORDS), "indeterminate")
  await second.runtime.recover()
  first.identity = { ...FIRST, runId: "run_B" }
  engine.phase = "refused"
  assert.equal(await first.runtime.submit(WORDS, again), "refused")
  await first.runtime.recover()
  assert.equal(records.size, 0)
  engine.asked.length = 0
  assert.equal(await second.runtime.submit(WORDS, again), "taken_over")
  assert.equal(records.size, 0)
  assert.ok(!engine.asked.includes("deliver intent_A"))
})
test("a delivered message another window cleaned up is still found delivered", CASE, async t => {
  const { engine, open, records } = app(t), first = open()
  assert.equal(await first.runtime.submit(WORDS), "indeterminate")
  records.clear()
  engine.phase = "accepted"
  assert.equal(await first.runtime.submit(WORDS, again), "delivered")
  assert.equal(records.size, 0)
})
test("Send again waits for the other window; the next message of its own window does not", CASE, async t => {
  const { engine, open } = app(t), first = open(), second = open("1")
  engine.hangs.add("deliver intent_A")
  const sent = first.runtime.submit(WORDS)
  await engine.seen("deliver intent_A")
  await second.runtime.recover()
  let answered = false
  const clicked = second.runtime.submit(WORDS, again).then(answer => { answered = true; return answer })
  await settle()
  engine.phase = "accepted"
  assert.equal(await second.runtime.submit(OTHER), "delivered")
  assert.equal(answered, false)
  engine.drop[0]()
  assert.deepEqual([await sent, await clicked], ["delivered", "delivered"])
})
test("the same message pressed again before it left waits for its own first send", CASE, async t => {
  const { engine, open } = app(t), page = open()
  engine.hangs.add("deliver intent_B")
  engine.phase = "refused"
  const earlier = page.runtime.submit(OTHER)
  await engine.seen("deliver intent_B")
  const answers = [page.runtime.submit(WORDS)]
  await settle()
  answers.push(page.runtime.submit(WORDS, again))
  await settle()
  assert.ok(!engine.asked.includes("deliver intent_A"))
  engine.drop[0]()
  assert.equal(await earlier, "refused")
  assert.deepEqual(await Promise.all(answers), ["refused", "taken_over"])
})
test("a window that leaves the conversation in the middle of a send does not hold the next one up", CASE, async t => {
  const { engine, open } = app(t), first = open()
  engine.hangs.add("deliver intent_A")
  void first.runtime.submit(WORDS)
  await engine.seen("deliver intent_A")
  first.runtime.dispose()
  const second = open("1")
  await second.runtime.recover()
  engine.phase = "refused"
  assert.equal(await second.runtime.submit(WORDS, again), "refused")
})
// Leaving frees the message for the next runtime, and the answer still on its way is saved as well (25 Dec 2026).
for (const last of ["the first answer", "the second question"]) test(`left in the middle of a send and opened again, ${last} comes last: the words are queued once`, CASE, async t => {
  const { engine, open } = app(t), first = open()
  engine.hangs.add("deliver intent_A")
  const sent = first.runtime.submit(WORDS)
  await engine.seen("deliver intent_A")
  first.runtime.dispose()
  const second = open("1")
  await second.runtime.recover()
  assert.deepEqual(second.rows, [WORDS.message])
  engine.phase = "refused"
  engine.asked.length = 0
  engine.hangs.add("reconcile intent_A")
  const clicked = second.runtime.submit(WORDS, again)
  await engine.seen("reconcile intent_A")
  const answers = last === "the first answer" ? [1, 0] : [0, 1]
  for (const answer of answers) { engine.answer[answer](); await settle() }
  assert.deepEqual([await sent, await clicked], last === "the first answer" ? ["indeterminate", "refused"] : ["refused", "indeterminate"])
  assert.equal(await second.runtime.submit(WORDS, again), "taken_over", "the next look says where the words are")
})
test("a send that fails lets go: the next Send again goes through", CASE, async t => {
  const { engine, open } = app(t), page = open()
  assert.equal(await page.runtime.submit(WORDS), "indeterminate")
  engine.blocked = true
  assert.equal(await page.runtime.submit(WORDS, again), "indeterminate")
  engine.blocked = false
  engine.phase = "accepted"
  assert.equal(await page.runtime.submit(WORDS, again), "delivered")
})
test("a first send that could not be saved goes to the queue and holds nothing up", CASE, async t => {
  const { engine, open } = app(t), page = open()
  engine.full = true
  assert.equal(await page.runtime.submit(WORDS), "refused")
  assert.deepEqual(engine.asked, [])
  engine.full = false
  engine.phase = "accepted"
  assert.equal(await page.runtime.submit(OTHER), "delivered")
})
for (const [what, locks] of [["has no locks", undefined], ["refuses the lock", { request: async () => { throw new DOMException("denied", "SecurityError") } }]] as const) {
  test(`a browser that ${what} sends and asks again as before`, CASE, async t => {
    const real = Object.getOwnPropertyDescriptor(globalThis, "navigator")!
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } })
    t.after(() => Object.defineProperty(globalThis, "navigator", real))
    const { engine, open } = app(t), page = open()
    assert.equal(await page.runtime.submit(WORDS), "indeterminate")
    engine.phase = "refused"
    assert.equal(await page.runtime.submit(WORDS, again), "refused")
    assert.equal(await page.runtime.submit(WORDS, again), "taken_over")
  })
}

// Known limit: with the record cleaned up as well, nothing says under which account the message was sent, so it stays unconfirmed.
for (const cleaned of [false, true]) test(`a window that was elsewhere while another took the message over ${cleaned ? "and cleaned up cannot tell" : "learns it on Send again"}`, CASE, async t => {
  const { engine, open, records } = app(t), first = open()
  assert.equal(await first.runtime.submit(WORDS), "indeterminate")
  engine.phase = "refused"
  assert.equal(await first.runtime.submit(WORDS, again), "refused")
  if (cleaned) records.clear()
  // The conversation is opened again: its row is still there, and this runtime has never seen the message.
  const second = open("1")
  await second.runtime.recover()
  assert.equal(await second.runtime.submit(WORDS, again), cleaned ? "indeterminate" : "taken_over")
  assert.equal(records.size, cleaned ? 0 : 1)
  assert.ok(!engine.asked.slice(1).includes("deliver intent_A"))
})
test("under another account a refused record says nothing", CASE, async t => {
  const { engine, open } = app(t), first = open()
  engine.phase = "refused"
  assert.equal(await first.runtime.submit(WORDS), "refused")
  const second = open("1")
  second.identity = { ...FIRST, accountKey: "another" }
  await second.runtime.recover()
  assert.equal(await second.runtime.submit(WORDS, again), "indeterminate")
})
for (const why of ["no word", "another account", "blocked storage"] as const) test(`${why}: the message stays unconfirmed, never taken over`, CASE, async t => {
  const { engine, open, records } = app(t), first = open()
  assert.equal(await first.runtime.submit(WORDS), "indeterminate")
  records.clear()
  const second = open("1")
  if (why !== "no word") engine.phase = "refused"
  if (why === "another account") first.identity = second.identity = { ...FIRST, accountKey: "another" }
  if (why === "blocked storage") engine.blocked = true
  engine.asked.length = 0
  for (const page of [first, second]) assert.equal(await page.runtime.submit(WORDS, again), "indeterminate")
  assert.ok(engine.asked.every(name => name === "reconcile intent_A"))
  assert.equal(records.size, 0)
})
test("the account changes while Send again waits for the other window: unconfirmed", CASE, async t => {
  const { engine, open } = app(t), first = open(), second = open("1")
  engine.hangs.add("deliver intent_A")
  const sent = first.runtime.submit(WORDS)
  await engine.seen("deliver intent_A")
  await second.runtime.recover()
  const clicked = second.runtime.submit(WORDS, again)
  await settle()
  second.identity = { ...FIRST, accountKey: "another" }
  engine.phase = "refused"
  engine.drop[0]()
  assert.deepEqual([await sent, await clicked], ["refused", "indeterminate"])
})
test("the account changes while the engine is asked: unconfirmed", CASE, async t => {
  const { engine, open, records } = app(t), page = open()
  assert.equal(await page.runtime.submit(WORDS), "indeterminate")
  records.clear()
  engine.phase = "refused"
  engine.asked.length = 0
  engine.hangs.add("reconcile intent_A")
  const clicked = page.runtime.submit(WORDS, again)
  await engine.seen("reconcile intent_A")
  page.identity = { ...FIRST, accountKey: "another" }
  engine.answer[0]()
  assert.equal(await clicked, "indeterminate")
})
