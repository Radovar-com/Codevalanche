import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioDecisionSends } from "../../app/studio/_components/codevalancheStudioDecisionSends.ts"
import { createCodevalancheStudioQuitGate } from "../../app/studio/_components/codevalancheStudioQuitGateModel.ts"

const choice = { key: "card", title: "Next step", conversationId: "chat", result: "Send answer" }

function fixture() {
  const timers = new Set<() => void>()
  const queue = createCodevalancheStudioDecisionSends({
    set(run) { timers.add(run); return run },
    clear(handle) { timers.delete(handle as () => void) },
  })
  return { timers, queue }
}

test("quit waits for the selected answer exactly once", async () => {
  const { queue, timers } = fixture()
  let acknowledge!: () => void
  const received = new Promise<void>(resolve => { acknowledge = resolve })
  const sent: string[] = []
  queue.schedule(choice, async () => {
    sent.push("Please check the invoice.")
    await received
    return { ok: true }
  })
  const [lateTimer] = timers
  const signals: string[] = []
  const gate = createCodevalancheStudioQuitGate({
    confirm: async () => "confirmed",
    send(signal) { signals.push(signal); return { ok: true } },
    confirmDraftsBeforeQuit: () => queue.flush(),
  })
  gate.onCloseRequested()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ["Please check the invoice."])
  assert.equal(queue.read()[0].phase, "sending")
  assert.equal(queue.undo(choice.key), false)
  assert.equal(signals.includes("quit"), false)
  lateTimer()
  const second = queue.flush()
  acknowledge()
  assert.equal(await second, true)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(queue.read()[0].phase, "sent")
  assert.equal(signals.at(-1), "quit")
  assert.equal(sent.length, 1)
})

test("undo prevents sending on quit", async () => {
  const { queue, timers } = fixture()
  let count = 0
  queue.schedule(choice, async () => { count++; return { ok: true } })
  const [cancelled] = timers
  assert.equal(queue.undo(choice.key), true)
  cancelled()
  assert.equal(await queue.flush(), true)
  assert.equal(count, 0)
  assert.deepEqual(queue.read(), [])
})

test("an unconfirmed answer keeps the window open without retrying", async () => {
  const { queue, timers } = fixture()
  let count = 0
  queue.schedule(choice, async () => { count++; throw new Error("Offline") })
  const [start] = timers
  start()
  assert.equal(await queue.flush(), false)
  assert.equal(await queue.flush(), false)
  assert.equal(count, 1)
  assert.equal(queue.read()[0].error, "Offline")
  queue.dismiss(choice.key)
  assert.equal(await queue.flush(), true)
})
