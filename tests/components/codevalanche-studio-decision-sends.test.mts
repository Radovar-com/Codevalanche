import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioDecisionSends, foldsCodevalancheStudioDecisionCard, CODEVALANCHE_STUDIO_DECISION_SENT_LINGER_MS } from "../../app/studio/_components/codevalancheStudioDecisionSends.ts"

// SPEC-DECISIONS §3 (Maintainer, 14 Nov 2026): a click folds the card, leaves after ~5 s; Undo only before it left.
function clock() {
  const queue: Array<{ at: number; run: () => void; id: number }> = []
  let now = 0, next = 0
  return {
    timers: { set: (run: () => void, ms: number) => { const id = ++next; queue.push({ at: now + ms, run, id }); return id }, clear: (id: unknown) => { const i = queue.findIndex(t => t.id === id); if (i >= 0) queue.splice(i, 1) } },
    async advance(ms: number) {
      now += ms
      for (;;) {
        queue.sort((a, b) => a.at - b.at)
        const due = queue[0]
        if (!due || due.at > now) break
        queue.shift(); due.run()
        await new Promise(resolve => setImmediate(resolve))
      }
    },
  }
}
const entry = { key: "approval:r:1", result: "Allow once", title: "Login page", conversationId: "c-a" }

test("Undo before the answer left: nothing is sent", async () => {
  const time = clock(); const sends = createCodevalancheStudioDecisionSends(time.timers, 5000)
  let sent = 0
  sends.schedule(entry, async () => { sent += 1; return { ok: true } })
  assert.equal(sends.read()[0]?.phase, "waiting")
  await time.advance(4000)
  assert.equal(sends.undo(entry.key), true)
  await time.advance(10_000)
  assert.equal(sent, 0)
  assert.deepEqual(sends.read(), [])
})

test("after the answer left there is no Undo; the line stays a moment, then goes", async () => {
  const time = clock(); const sends = createCodevalancheStudioDecisionSends(time.timers, 5000)
  let sent = 0
  sends.schedule(entry, async () => { sent += 1; return { ok: true } })
  sends.schedule(entry, async () => { sent += 1; return { ok: true } }) // a double click is one answer
  await time.advance(5000)
  assert.equal(sent, 1)
  assert.equal(sends.read()[0]?.phase, "sent")
  assert.equal(sends.undo(entry.key), false, "too late to take back")
  await time.advance(CODEVALANCHE_STUDIO_DECISION_SENT_LINGER_MS)
  assert.deepEqual(sends.read(), [])
})

test("an answer nobody waits for goes away; any other failure is a red line with the real reason", async () => {
  const time = clock(); const sends = createCodevalancheStudioDecisionSends(time.timers, 5000)
  sends.schedule(entry, async () => ({ ok: false, notNeeded: true, message: "No longer needed" }))
  sends.schedule({ ...entry, key: "approval:r:2" }, async () => ({ ok: false, notNeeded: false, message: "The agent stopped." }))
  sends.schedule({ ...entry, key: "approval:r:3" }, async () => { throw new Error("Failed to fetch") })
  await time.advance(5000)
  assert.deepEqual(sends.read().map(send => [send.key, send.phase, send.error]), [["approval:r:2", "failed", "The agent stopped."], ["approval:r:3", "failed", "Failed to fetch"]])
  sends.dismiss("approval:r:2")
  assert.equal(sends.read().length, 1)
})

// n10 U1a 0022: a request that closed before the answer arrived (the agent that asked stopped) says
// so for a moment, like a sent answer, and is neither a failure to retry nor silently gone.
test("an answer to a request that closed says why, then goes", async () => {
  const time = clock(); const sends = createCodevalancheStudioDecisionSends(time.timers, 5000)
  sends.schedule(entry, async () => ({ ok: false, closed: "The agent that asked has stopped." }))
  await time.advance(5000)
  assert.deepEqual(sends.read().map(send => [send.phase, send.error]), [["closed", "The agent that asked has stopped."]])
  sends.dismiss(entry.key)
  assert.equal(sends.read().length, 1, "not a failure to put away")
  await time.advance(CODEVALANCHE_STUDIO_DECISION_SENT_LINGER_MS)
  assert.deepEqual(sends.read(), [])
})

// 25 Dec 2026, seen in the app: "That did not work. Try again." with nothing to try again on; the card came
// back only after Close. A refused answer gives the card back at once, and a second answer leaves from it.
test("a refused answer gives its card back, and the next answer takes the red line's place", async () => {
  const time = clock(); const sends = createCodevalancheStudioDecisionSends(time.timers, 5000)
  sends.schedule(entry, async () => ({ ok: false, notNeeded: false, message: "That did not work. Try again." }))
  assert.equal(foldsCodevalancheStudioDecisionCard(sends.read()[0]!), true, "folded while it waits to leave")
  await time.advance(5000)
  assert.deepEqual(sends.read().map(send => [send.phase, foldsCodevalancheStudioDecisionCard(send)]), [["failed", false]])
  let sent = 0
  sends.schedule({ ...entry, result: "Deny" }, async () => { sent += 1; return { ok: true } })
  assert.deepEqual(sends.read().map(send => [send.phase, send.result, send.error]), [["waiting", "Deny", null]])
  await time.advance(5000)
  assert.deepEqual([sent, sends.read()[0]?.phase], [1, "sent"])
})

test("an answer that may have arrived keeps its card folded", async () => {
  const time = clock(); const sends = createCodevalancheStudioDecisionSends(time.timers, 5000)
  sends.schedule(entry, async () => ({ ok: false, notNeeded: false, message: "No confirmation yet.", unconfirmedRunId: "r" }))
  await time.advance(5000)
  assert.equal(foldsCodevalancheStudioDecisionCard(sends.read()[0]!), true)
  sends.schedule(entry, async () => ({ ok: true }))
  assert.equal(sends.read()[0]?.phase, "unconfirmed", "not sent twice")
})
