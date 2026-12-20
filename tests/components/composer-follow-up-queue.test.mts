/**
 * Queued follow-ups (V-185).
 *
 * Four rules, each with a failure mode that has shipped in chat UIs before:
 * ordering (the queue silently reorders and the user's second thought runs
 * first), dedupe (an impatient double-enter queues the same ask twice and it
 * runs twice), cancel (the entry disappears from the list but still fires),
 * and run-end (a failed run auto-fires the whole queue into the failure).
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  cancelAllStudioComposerFollowUps,
  cancelStudioComposerFollowUp,
  describeStudioComposerFollowUpQueue,
  drainStudioComposerFollowUps,
  enqueueStudioComposerFollowUp,
  resolveStudioComposerFollowUpDrainOnRunEnd,
  STUDIO_COMPOSER_FOLLOW_UP_LIMIT,
  takeNextStudioComposerFollowUp,
  type StudioComposerFollowUpLike,
} from "../../app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts"
import { STUDIO_CHAT_QUEUED_PROMPT_LIMIT } from "../../app/studio/_components/containers/agentChatQueuedPromptOperations.ts"

type FollowUp = StudioComposerFollowUpLike

function followUp(id: string, body = `body ${id}`): FollowUp {
  return { id, body }
}

function queueOf(...bodies: string[]): FollowUp[] {
  return bodies.map((body, index) => followUp(`f${index + 1}`, body))
}

test("the limit is the shipped queue limit, not a second one", () => {
  assert.equal(STUDIO_COMPOSER_FOLLOW_UP_LIMIT, STUDIO_CHAT_QUEUED_PROMPT_LIMIT)
})

test("follow-ups queue at the back, in the order they were typed", () => {
  let queue: FollowUp[] = []
  for (const id of ["a", "b", "c"]) {
    const result = enqueueStudioComposerFollowUp(queue, followUp(id))
    assert.equal(result.status, "queued")
    queue = result.queue
  }
  assert.deepEqual(queue.map((entry) => entry.id), ["a", "b", "c"])
})

test("an identical body is reported as a duplicate and not queued twice", () => {
  const queue = queueOf("run the tests")
  const result = enqueueStudioComposerFollowUp(queue, followUp("f2", "run the tests"))
  assert.equal(result.status, "duplicate")
  if (result.status !== "duplicate") return
  assert.equal(result.duplicateOfId, "f1")
  assert.deepEqual(result.queue, queue)
})

test("dedupe ignores surrounding and repeated whitespace", () => {
  const queue = queueOf("run the tests")
  const result = enqueueStudioComposerFollowUp(queue, followUp("f2", "  run   the\ntests  "))
  assert.equal(result.status, "duplicate")
})

test("dedupe is by body, not by id - a different ask with a new id still queues", () => {
  const queue = queueOf("run the tests")
  const result = enqueueStudioComposerFollowUp(queue, followUp("f2", "run the linter"))
  assert.equal(result.status, "queued")
  assert.equal(result.queue.length, 2)
})

test("re-submitting the same id is refused rather than duplicating the entry", () => {
  const queue = queueOf("run the tests")
  const result = enqueueStudioComposerFollowUp(queue, followUp("f1", "something else"))
  assert.equal(result.status, "refused")
  if (result.status !== "refused") return
  assert.equal(result.reason, "duplicate-id")
  assert.deepEqual(result.queue, queue)
})

test("an empty or whitespace-only follow-up is refused", () => {
  for (const body of ["", "   ", "\n\t "]) {
    const result = enqueueStudioComposerFollowUp([], followUp("f1", body))
    assert.equal(result.status, "refused")
    if (result.status !== "refused") continue
    assert.equal(result.reason, "empty-body")
  }
})

test("a full queue refuses and keeps every existing entry", () => {
  const queue = Array.from({ length: STUDIO_COMPOSER_FOLLOW_UP_LIMIT }, (_, index) =>
    followUp(`f${index}`, `body ${index}`))
  const result = enqueueStudioComposerFollowUp(queue, followUp("extra", "one more"))
  assert.equal(result.status, "refused")
  if (result.status !== "refused") return
  assert.equal(result.reason, "queue-full")
  assert.deepEqual(result.queue, queue)
})

test("every refusal still returns the queue intact - a caller that ignores status drops nothing", () => {
  const queue = queueOf("a", "b")
  const refusals = [
    enqueueStudioComposerFollowUp(queue, followUp("f3", "  ")),
    enqueueStudioComposerFollowUp(queue, followUp("f1", "x")),
    enqueueStudioComposerFollowUp(queue, followUp("f4", "a")),
  ]
  for (const result of refusals) {
    assert.deepEqual(result.queue.map((entry) => entry.id), ["f1", "f2"])
  }
})

test("cancelling one entry removes exactly it and preserves the order of the rest", () => {
  const queue = queueOf("a", "b", "c")
  const result = cancelStudioComposerFollowUp(queue, "f2")
  assert.equal(result.status, "cancelled")
  if (result.status !== "cancelled") return
  assert.equal(result.cancelled.id, "f2")
  assert.deepEqual(result.queue.map((entry) => entry.id), ["f1", "f3"])
})

test("cancelling an id that is not queued says so instead of reporting a silent success", () => {
  const queue = queueOf("a", "b")
  const result = cancelStudioComposerFollowUp(queue, "nope")
  assert.equal(result.status, "missing")
  assert.deepEqual(result.queue.map((entry) => entry.id), ["f1", "f2"])
})

test("cancel-all empties the queue and hands back what it discarded, in order", () => {
  const queue = queueOf("a", "b", "c")
  const result = cancelAllStudioComposerFollowUps(queue)
  assert.deepEqual(result.queue, [])
  assert.deepEqual(result.cancelled.map((entry) => entry.id), ["f1", "f2", "f3"])
})

test("cancel-all on an empty queue is a no-op, not an error", () => {
  assert.deepEqual(cancelAllStudioComposerFollowUps([]), { queue: [], cancelled: [] })
})

test("taking the next follow-up is FIFO and never reorders the remainder", () => {
  let queue = queueOf("a", "b", "c")
  const order: string[] = []
  for (let step = 0; step < 3; step += 1) {
    const taken = takeNextStudioComposerFollowUp(queue)
    assert.notEqual(taken.followUp, null)
    order.push(taken.followUp?.id ?? "")
    queue = taken.queue
  }
  assert.deepEqual(order, ["f1", "f2", "f3"])
  assert.deepEqual(queue, [])
  assert.deepEqual(takeNextStudioComposerFollowUp(queue), { followUp: null, queue: [] })
})

test("draining hands back every entry in queue order and leaves nothing behind", () => {
  const result = drainStudioComposerFollowUps(queueOf("a", "b", "c"))
  assert.deepEqual(result.drained.map((entry) => entry.id), ["f1", "f2", "f3"])
  assert.deepEqual(result.queue, [])
})

test("no operation mutates the queue it was given", () => {
  const queue = queueOf("a", "b", "c")
  const snapshot = queue.map((entry) => entry.id)
  enqueueStudioComposerFollowUp(queue, followUp("f9", "d"))
  cancelStudioComposerFollowUp(queue, "f2")
  cancelAllStudioComposerFollowUps(queue)
  takeNextStudioComposerFollowUp(queue)
  drainStudioComposerFollowUps(queue)
  resolveStudioComposerFollowUpDrainOnRunEnd({ queue, outcome: "completed" })
  assert.deepEqual(queue.map((entry) => entry.id), snapshot)
})

test("a completed run starts exactly the next follow-up, in order", () => {
  const result = resolveStudioComposerFollowUpDrainOnRunEnd({
    queue: queueOf("a", "b", "c"),
    outcome: "completed",
  })
  assert.equal(result.action, "start-next")
  if (result.action !== "start-next") return
  assert.equal(result.followUp.id, "f1")
  assert.deepEqual(result.queue.map((entry) => entry.id), ["f2", "f3"])
})

type StudioComposerFollowUpRunOutcome = Parameters<typeof resolveStudioComposerFollowUpDrainOnRunEnd>[0]["outcome"]

const NON_COMPLETION: StudioComposerFollowUpRunOutcome[] = ["failed", "cancelled", "interrupted"]

for (const outcome of NON_COMPLETION) {
  test(`a run that ${outcome} HOLDS the queue instead of firing into a broken run`, () => {
    const result = resolveStudioComposerFollowUpDrainOnRunEnd({
      queue: queueOf("a", "b"),
      outcome,
    })
    assert.equal(result.action, "hold")
    if (result.action !== "hold") return
    assert.equal(result.reason, "run-did-not-complete")
    assert.deepEqual(result.queue.map((entry) => entry.id), ["f1", "f2"])
  })
}

test("a run ending with nothing queued is idle for every outcome", () => {
  for (const outcome of ["completed", ...NON_COMPLETION] as StudioComposerFollowUpRunOutcome[]) {
    const result = resolveStudioComposerFollowUpDrainOnRunEnd({ queue: [], outcome })
    assert.equal(result.action, "idle")
    assert.deepEqual(result.queue, [])
  }
})

test("repeated completed runs drain the whole queue in the original order", () => {
  let queue: readonly FollowUp[] = queueOf("a", "b", "c")
  const started: string[] = []
  for (let step = 0; step < 4; step += 1) {
    const result = resolveStudioComposerFollowUpDrainOnRunEnd({ queue, outcome: "completed" })
    queue = result.queue
    if (result.action === "start-next") started.push(result.followUp.id)
  }
  assert.deepEqual(started, ["f1", "f2", "f3"])
  assert.deepEqual(queue, [])
})

test("the queue description drives the badge without inventing a count", () => {
  assert.deepEqual(describeStudioComposerFollowUpQueue([]), {
    count: 0,
    remaining: STUDIO_COMPOSER_FOLLOW_UP_LIMIT,
    isFull: false,
    label: "0 follow-ups queued",
  })
  assert.equal(describeStudioComposerFollowUpQueue(queueOf("a")).label, "1 follow-up queued")
  const full = Array.from({ length: STUDIO_COMPOSER_FOLLOW_UP_LIMIT }, (_, index) => ({ id: `f${index}` }))
  assert.equal(describeStudioComposerFollowUpQueue(full).isFull, true)
  assert.equal(describeStudioComposerFollowUpQueue(full).remaining, 0)
})
