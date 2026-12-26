/**
 * 23 Dec 2026: the number of streams the page keeps open does not grow with the
 * number of agents, and a run that loses its stream loses no event.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { createRunStreamSeats } from "../../lib/client-runtime/codevalancheRunStreamSeatPlan.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { openAgentChatRunStreamSeat } from "../../app/studio/_components/containers/agentChatRunStreamSeat.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentWireTypes.ts"
import { studioRunsPath, studioSendFrame, studioSendReceipt } from "../_helpers/codevalancheStudioSendFixture.mts"

const settle = async (turns = 20) => { for (let i = 0; i < turns; i += 1) await new Promise<void>(resolve => setImmediate(resolve)) }

for (const agents of [1, 2, 3, 5, 8]) {
  test(`with ${agents} agents at most five of the six connections are kept, and the run on screen has one`, async () => {
    const seats = createRunStreamSeats()
    const window = {}
    const live = new Set<string>()
    let most = 0
    let fixed = 0
    const count = () => { most = Math.max(most, fixed + live.size) }
    const holdFixed = () => { fixed += 1; const release = seats.holdFixed(); return () => { fixed -= 1; release() } }
    holdFixed(); holdFixed()
    for (let i = 0; i < agents; i += 1) {
      seats.show(window, `c${i}`)
      await settle(1)
      const claim = seats.claim({ conversationKey: `c${i}`, onChange: seated => { if (seated) live.add(`c${i}`); else live.delete(`c${i}`); count() } })
      if (claim.seated()) live.add(`c${i}`)
      count()
      await settle(1)
      assert.deepEqual([...live], [`c${i}`], "only the conversation on screen")
    }
    const releaseAttention = holdFixed()
    const releaseAndroid = holdFixed()
    count()
    await settle(1)
    assert.deepEqual([...live], [`c${agents - 1}`], "the run on screen keeps its stream")
    assert.ok(most <= 5, `${most} connections kept`)
    releaseAttention(); releaseAndroid()
    seats.show(window, "c0")
    await settle(1)
    assert.deepEqual([...live], ["c0"], "coming back gives the seat back")
    seats.show(window, null)
    await settle(1)
    assert.deepEqual([...live], [], "a screen without a conversation keeps no run stream")
  })
}

test("a Coordinator and the agent opened beside it are both live, with one connection free", async () => {
  const seats = createRunStreamSeats()
  const fixed = 3
  for (let i = 0; i < fixed; i += 1) seats.holdFixed()
  const claims = ["coordinator", "agent", "third"].map(conversationKey => seats.claim({ conversationKey, onChange: () => {} }))
  seats.show({}, "coordinator")
  await settle(1)
  seats.show({}, "agent")
  await settle(1)
  assert.deepEqual(claims.map(claim => claim.seated()), [true, true, false], "opening the agent does not quiet the Coordinator")
  assert.ok(fixed + claims.filter(claim => claim.seated()).length <= 5)
  seats.show({}, "third")
  await settle(1)
  assert.deepEqual(claims.map(claim => claim.seated()), [false, true, true])
  assert.deepEqual(claims.map(claim => claim.onScreen()), [true, true, true])
})

test("a run on screen without a stream is read at the caller's pace; off screen, when told or slowly", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const seats = createRunStreamSeats()
  for (let i = 0; i < 4; i += 1) seats.holdFixed()
  const first = {}
  seats.show(first, "shown")
  seats.show({}, "last")
  seats.claim({ conversationKey: "last", onChange: () => {} })
  const lifetime = new AbortController()
  const seat = openAgentChatRunStreamSeat({
    conversationKey: "shown", pinned: false, signal: lifetime.signal, seats,
    watchRun: () => ({ healthy: () => true, release: () => {} }),
    observe: () => () => assert.fail("no connection is left for it"),
  })
  await settle(1)
  const follow = seat.follow({ runId: "run_1", ledger: {} as never, onEvents: () => {}, onProjectsAction: () => {} })
  await follow.sleep(5_000)
  let reads = 0
  void follow.sleep(5_000).then(() => { reads += 1 })
  t.mock.timers.tick(5_000)
  await settle(2)
  assert.equal(reads, 1, "its words are on screen: they do not wait 15 s")
  seats.show(first, "another")
  await settle(1)
  void follow.sleep(5_000).then(() => { reads += 1 })
  t.mock.timers.tick(5_000)
  await settle(2)
  assert.equal(reads, 1)
  t.mock.timers.tick(10_000)
  await settle(2)
  assert.equal(reads, 2)
  follow.stop()
  seat.release()
})

test("two conversations side by side share what is left, the last one shown first", async () => {
  const seats = createRunStreamSeats()
  seats.holdFixed(); seats.holdFixed(); seats.holdFixed(); seats.holdFixed()
  const a = seats.claim({ conversationKey: "a", onChange: () => {} })
  const b = seats.claim({ conversationKey: "b", onChange: () => {} })
  assert.ok(a.seated() && b.seated(), "nothing said what is on screen yet")
  seats.show({}, "a")
  seats.show({}, "b")
  await settle(1)
  assert.deepEqual([a.seated(), b.seated()], [false, true])
  b.release()
  await settle(1)
  assert.equal(a.seated(), true)
})

test("a new conversation's first run keeps its seat while its page opens, and the next draft does not take it over", async () => {
  const seats = createRunStreamSeats()
  const window = {}
  seats.show(window, "draft")
  const changes: boolean[] = []
  const run = seats.claim({ conversationKey: "real", writtenIn: "draft", onChange: seated => changes.push(seated) })
  assert.equal(run.seated(), true)
  seats.show(window, null)
  seats.show(window, "real")
  await settle(1)
  assert.deepEqual(changes, [], "one screen change is one assignment")
  seats.show(window, "draft")
  await settle(1)
  assert.deepEqual(changes, [false])
})

const RUN_ID = "run_1"
const event = (seq: number, kind = "tool.stdout", payload: unknown = { chunk: `line ${seq}` }) => ({
  id: `event_${seq}`, runId: RUN_ID, seq, ts: `2026-12-23T02:00:${String(seq).padStart(2, "0")}.000Z`, kind, payload,
}) as unknown as CodevalancheAgentEvent
const state = { runId: RUN_ID, status: "running", toolCalls: {}, pendingApprovalIds: [], approvals: {} }

test("a parked send keeps the message, lets the connection go after the receipt, and every event is drawn once", async () => {
  const receipt = Promise.withResolvers<void>()
  let streamOpen = false
  let write!: (text: string) => void
  const drawn: number[] = []
  const watchers = new Set<() => void>()
  const seats = createRunStreamSeats()
  const window = {}
  seats.show(window, "c")
  await settle(1)
  const lifetime = new AbortController()
  const attachments: { after: number; emit(event: CodevalancheAgentEvent): void; signal: AbortSignal }[] = []
  const seat = openAgentChatRunStreamSeat({
    conversationKey: "c", pinned: false, signal: lifetime.signal, seats,
    watchRun: (_run, change) => { watchers.add(change); return { healthy: () => true, release: () => { watchers.delete(change) } } },
    observe: () => (after, emit, signal) => new Promise(resolve => {
      attachments.push({ after, emit, signal })
      signal.addEventListener("abort", () => resolve({ kind: "aborted" } as never), { once: true })
    }),
  })
  const sent = startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo", workspaceId: "workspace_1", conversationId: "c", admissionKey: "press_1", prompt: "Go", park: seat.park,
    onEvent: received => { drawn.push(received.seq) },
    fetchImpl: (async (url: string, init?: RequestInit) => {
      assert.equal(url, studioRunsPath)
      streamOpen = true
      init!.signal!.addEventListener("abort", () => { streamOpen = false }, { once: true })
      return new Response(new ReadableStream({
        async start(controller) {
          write = text => controller.enqueue(new TextEncoder().encode(text))
          init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason), { once: true })
          await receipt.promise
          write(studioSendFrame("send_receipt", studioSendReceipt(init as never, RUN_ID, state as never)))
        },
      }), { headers: { "content-type": "text/event-stream" } })
    }) as never,
  })
  await settle()
  seats.show(window, "other")
  await settle()
  assert.equal(streamOpen, true, "the message itself is never let go")
  receipt.resolve()
  const result = await sent
  assert.equal(streamOpen, false, "confirmed: its connection is free")
  assert.equal(result.transportLost, true)
  assert.ok(result.sendLedger)

  let reads = 0
  const follow = seat.follow({ runId: RUN_ID, ledger: result.sendLedger, onProjectsAction: () => {}, onEvents: events => { drawn.push(...events.map(e => e.seq)) } })
  const next = () => follow.sleep(5_000).then(() => { reads += 1 })
  await next()
  void next()
  await settle()
  assert.equal(reads, 1, "nothing changed: no second read")
  for (const change of watchers) change()
  await settle()
  assert.equal(reads, 2, "the run needs the person: it is read at once")
  assert.equal(attachments.length, 0, "off screen: no stream")

  seats.show(window, "c")
  await settle()
  assert.equal(attachments.length, 1)
  for (const seq of [1, 2]) attachments[0]!.emit(event(seq))
  seats.show(window, "other")
  await settle()
  assert.equal(attachments[0]!.signal.aborted, true)
  attachments[0]!.emit(event(3))
  seats.show(window, "c")
  await settle()
  assert.equal(attachments[1]!.after, 2, "it goes on after the last event held")
  for (const seq of [2, 3, 4]) attachments[1]!.emit(event(seq))
  assert.deepEqual(drawn, [1, 2, 3, 4], "each event once, in order")
  follow.stop()
  seat.release()
  assert.equal(watchers.size, 0)
  assert.equal(attachments[1]!.signal.aborted, true)
})
