/**
 * COR-STOP3 (6 Dec 2026): a Stop pressed while a run is live reaches the app.
 *
 * Proof from the probe (t10, stop3-diag): the page talks to the app over
 * HTTP/1.1 on one address, and the browser opens at most six connections to
 * it. With a live run all six were taken: notifications, running work,
 * attention, the open run's events, the embedded browser's 25 s held ask and
 * the browser-consent held ask. The Stop POST waited in the browser's queue,
 * was aborted by its own 8 s limit twice (`net::ERR_ABORTED` at 9.2 s and
 * 17.2 s) and never reached the app; the agent kept working.
 *
 * This test runs the real Stop request, the real embedded-browser worker and
 * the real consent watch through a transport that behaves like the browser:
 * six connections, the rest wait in order.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheHeldAsks } from "../../lib/client-runtime/codevalancheHeldAsks.ts"
import { prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { createCodevalancheEmbeddedBrowserWorker } from "../../app/studio/_components/useCodevalancheEmbeddedBrowserAgent.ts"
import { createCodevalancheStudioBrowserAgentActivity } from "../../app/studio/_components/codevalancheStudioBrowserAgentActivity.ts"
import { createCodevalancheDesktopBrowserConsentWatch } from "../../lib/desktop/codevalancheDesktopBrowserConsentWatch.ts"
import { startCompletionScheduledBrowserPoll, startVisibleCompletionScheduledBrowserPoll } from "../../lib/ui/browserTimer.ts"

test("Stop calls the transport directly and keeps priority across a timeout and another client", async () => {
  const asks = createCodevalancheHeldAsks()
  const calls: { run: string; body: string; caller: string }[] = []
  const actions: string[] = []
  const unhold = asks.hold(() => actions.push("yield"))
  let accept!: () => void
  const stopA = requestCodevalancheAgentRunCancel(
    { runId: "run_A", requestId: "same-press", pressedAtMs: 1_800_000_000_000, viewEpoch: "image", viewSeq: 9 },
    async (_url, init) => {
      actions.push("POST")
      calls.push({ run: "A", body: init!.body!, caller: new Error().stack!.split("\n")[2]! })
      if (calls.length === 1) throw new DOMException("first attempt", "TimeoutError")
      return Response.json({ ok: true, runId: "run_A", state: { status: "cancel_requested" } })
    }, 8_000, asks,
  )
  assert.deepEqual(actions, ["yield", "POST"], "Stop starts synchronously after the held ask gives way")
  unhold()
  let resumed = false
  const waiting = asks.whenClear()
  assert.ok(waiting)
  void waiting.then(() => { resumed = true })
  const stopB = requestCodevalancheAgentRunCancel({ runId: "run_B" }, async (_url, init) => {
    calls.push({ run: "B", body: init!.body!, caller: new Error().stack!.split("\n")[2]! })
    await new Promise<void>(resolve => { accept = resolve })
    return Response.json({ ok: true, runId: "run_B", state: { status: "cancel_requested" } })
  }, 8_000, asks)
  await stopA
  assert.equal(resumed, false, "client B still holds priority")
  assert.ok(asks.whenClear())
  accept()
  await stopB
  await waiting
  assert.equal(resumed, true)
  assert.equal(asks.whenClear(), null)
  assert.deepEqual(calls.map(call => call.run), ["A", "B", "A"])
  assert.equal(calls[0]!.body, calls[2]!.body)
  assert.equal(JSON.parse(calls[0]!.body).id, "same-press")
  for (const call of calls) assert.match(call.caller, /\brequestCodevalancheAgentRunCancel\b/u)
})

test("a dispatched Stop keeps its urgent slot and retries only a timeout with a fresh signal", async () => {
  const asks = createCodevalancheHeldAsks()
  const order: string[] = []
  const unhold = asks.hold(() => order.push("yield"))
  const started = prepareCodevalancheAgentRunCancel({
    runId: "run_A", requestId: "one-press", viewEpoch: "image", viewSeq: 7, pressedAtMs: 1_800_000_000_000,
  }, 8_000, asks)
  assert.deepEqual(order, ["yield"])
  const sent = Promise.withResolvers<Response>()
  order.push("POST")
  const stop = requestCodevalancheAgentRunCancel({ started, pending: sent.promise }, async (path, init) => {
    order.push("retry")
    assert.ok(asks.whenClear())
    assert.equal(path, started.path)
    assert.equal(init?.body, started.init.body)
    assert.notEqual(init?.signal, started.init.signal)
    assert.ok(init?.signal)
    return Response.json({ ok: true, runId: "run_A", state: { status: "cancel_requested" } })
  })
  assert.ok(asks.whenClear())
  assert.deepEqual(order, ["yield", "POST"])
  sent.reject(new DOMException("deadline", "TimeoutError"))
  assert.equal((await stop).ok, true)
  assert.deepEqual(order, ["yield", "POST", "retry"])
  assert.equal(asks.whenClear(), null)
  unhold()
  assert.throws(() => prepareCodevalancheAgentRunCancel({ runId: "run_B" }, -1, asks), RangeError)
  assert.equal(asks.whenClear(), null, "failed preparation also releases priority")
})

test("an urgent request releases only its own connections and a failed late registration leaves no callback", () => {
  const asks = createCodevalancheHeldAsks()
  const a = asks.beginUrgent()
  const b = asks.beginUrgent()
  assert.throws(() => asks.hold(() => { throw new Error("failed late ask") }), /failed late ask/u)
  a()
  a()
  assert.ok(asks.whenClear(), "the second request is still in flight")
  b()
  assert.equal(asks.whenClear(), null)
  const release = asks.beginUrgent()
  release()
  assert.equal(asks.whenClear(), null)
})

test("an abandoned navigation gives up only its own priority, even when the load settles later", async () => {
  const asks = createCodevalancheHeldAsks()
  const back = new AbortController()
  let finishRead!: () => void
  const read = asks.urgent(() => new Promise<void>(resolve => { finishRead = resolve }), back.signal)
  const finishStop = asks.beginUrgent()
  back.abort()
  assert.ok(asks.whenClear(), "Stop still has priority")
  finishStop()
  assert.equal(asks.whenClear(), null, "abandoned read does not keep the polls paused")
  const next = asks.beginUrgent()
  finishRead()
  await read
  assert.ok(asks.whenClear(), "late completion cannot release a newer Stop")
  next()
  assert.equal(asks.whenClear(), null)
})

test("a failed handover or transport cannot leave held asks waiting forever", async () => {
  const asks = createCodevalancheHeldAsks()
  const unhold = asks.hold(() => { throw new Error("handover failed") })
  let posts = 0
  const stop = () => requestCodevalancheAgentRunCancel({ runId: "run_A" }, async () => {
    posts += 1
    throw new Error("network refused")
  }, 8_000, asks)
  await assert.rejects(stop(), /handover failed/u)
  unhold()
  assert.equal(posts, 0)
  assert.equal(asks.whenClear(), null, "failed handover releases its priority")
  await assert.rejects(stop(), /network refused/u)
  assert.equal(posts, 1, "a refusal is not a timeout")
  assert.equal(asks.whenClear(), null)
})

const CONNECTIONS_PER_ADDRESS = 6
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const turns = async (count: number) => { for (let i = 0; i < count; i += 1) await settle() }

/** The browser's six connections to one address; a request past them waits its turn, in order. */
function createBrowserConnections() {
  let busy = 0
  const queue: Array<() => void> = []
  const reached: string[] = []
  const free = () => {
    busy -= 1
    queue.shift()?.()
  }
  async function send(label: string, signal: AbortSignal | undefined, serve: (signal: AbortSignal | undefined) => Promise<Response>) {
    if (busy >= CONNECTIONS_PER_ADDRESS) {
      await new Promise<void>((resolve, reject) => {
        const turn = () => {
          signal?.removeEventListener("abort", gaveUp)
          resolve()
        }
        const gaveUp = () => {
          const at = queue.indexOf(turn)
          if (at >= 0) queue.splice(at, 1)
          reject(signal!.reason)
        }
        queue.push(turn)
        signal?.addEventListener("abort", gaveUp, { once: true })
      })
    }
    signal?.throwIfAborted()
    busy += 1
    reached.push(label)
    try {
      return await serve(signal)
    } finally {
      free()
    }
  }
  return { send, reached, busy: () => busy, waiting: () => queue.length }
}

/** An answer the app holds until the page lets the request go (a stream, a held ask). */
function heldUntilLetGo(signal: AbortSignal | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

test("Stop reaches the app while six connections are held, and the held asks come back after it", async t => {
  const browser = createBrowserConnections()
  const forever = new AbortController()
  t.after(() => forever.abort())

  // Four streams that stay open for the whole run.
  for (const stream of ["state-notifications", "live/stream", "attention/stream", "runs/run_A/events/stream"]) {
    void browser.send(stream, forever.signal, heldUntilLetGo).catch(() => undefined)
  }

  // The embedded browser's held ask for commands.
  const browserAsks: string[] = []
  const worker = createCodevalancheEmbeddedBrowserWorker({
    activity: createCodevalancheStudioBrowserAgentActivity(),
    openPage: () => undefined,
    workspaceId: "ws_1",
    clientId: "ws_1-client",
    agent: async () => ({ ok: true, result: { tabs: [], screenshotSupported: false } }),
    fetch: (url, init) => {
      if (init?.method === "POST") return browser.send("browser-agent POST", init.signal ?? undefined, async () => Response.json({ ok: true }))
      browserAsks.push(url)
      return browser.send("browser-agent held ask", init?.signal ?? undefined, heldUntilLetGo)
    },
  })
  t.after(() => worker.dispose())

  // The browser-consent held ask.
  const consentAsks: string[] = []
  let polling = true
  t.after(() => { polling = false })
  const consent = createCodevalancheDesktopBrowserConsentWatch({
    fetchPending: async () => [],
    decide: async () => true,
    startPoll: (task) => {
      void (async () => { while (polling) { await task(); await settle() } })()
      return () => { polling = false }
    },
    waitForChange: async ({ signal }) => {
      consentAsks.push("ask")
      await browser.send("consent held ask", signal, heldUntilLetGo)
      return null
    },
  })
  const releaseConsent = consent.retain("ws_1", { live: true })
  t.after(releaseConsent)

  worker.setRunActive(true)
  for (let i = 0; i < 20 && browser.busy() < CONNECTIONS_PER_ADDRESS; i += 1) await settle()
  assert.equal(browser.busy(), CONNECTIONS_PER_ADDRESS, "a live run holds all six connections, as in the probe")
  const browserAsksBefore = browserAsks.length
  const consentAsksBefore = consentAsks.length

  // Stop, with a short limit standing in for the 8 s one.
  let heldAsksWhileStopWaited = 0
  const stopped = await requestCodevalancheAgentRunCancel(
    { runId: "run_A", requestId: "req_cancel_A", reason: "user" },
    ((url: string, init?: RequestInit) => browser.send("cancel", init?.signal ?? undefined, async () => {
      // Time for a held ask to come back, if anything let it.
      await turns(20)
      heldAsksWhileStopWaited = browserAsks.length - browserAsksBefore + consentAsks.length - consentAsksBefore
      return Response.json({ ok: true, runId: "run_A", state: { status: "cancel_requested" } })
    })) as never,
    200,
  ).catch((error: unknown) => error)

  assert.ok(!(stopped instanceof Error), `the Stop must reach the app, not run out of time in the browser's queue (${String(stopped)})`)
  assert.equal((stopped as { ok?: boolean }).ok, true)
  assert.ok(browser.reached.includes("cancel"), "the app received the Stop")
  assert.equal(heldAsksWhileStopWaited, 0, "no held ask is asked again while the Stop waits for its answer")

  // The held asks come back once the Stop has its answer.
  for (let i = 0; i < 50 && (browserAsks.length === browserAsksBefore || consentAsks.length === consentAsksBefore); i += 1) await settle()
  assert.ok(browserAsks.length > browserAsksBefore, "the embedded browser asks for commands again")
  assert.ok(consentAsks.length > consentAsksBefore, "the consent watch asks again")
  assert.equal(browser.waiting(), 0, "nothing is left waiting in the browser's queue")
})

test("held asks: sent at once when nothing is urgent; one started during a Stop is let go; a gone page stops waiting", async () => {
  const asks = createCodevalancheHeldAsks()
  assert.equal(asks.whenClear(), null, "nothing urgent: the held ask is sent in the same turn")

  let finishStop!: () => void
  const stop = asks.urgent(() => new Promise<string>(resolve => { finishStop = () => resolve("stopped") }))
  let lateLetGo = 0
  const unhold = asks.hold(() => { lateLetGo += 1 })
  assert.equal(lateLetGo, 1, "a held ask registered while a Stop is under way lets go at once")
  unhold()

  const gone = new AbortController()
  const pageGone = asks.whenClear(gone.signal)
  const afterStop = asks.whenClear()
  assert.ok(pageGone && afterStop)
  let resumed = false
  void afterStop.then(() => { resumed = true })
  gone.abort()
  await pageGone
  await settle()
  assert.equal(resumed, false, "the other held ask still waits for the Stop")
  finishStop()
  assert.equal(await stop, "stopped")
  await settle()
  assert.equal(resumed, true, "the Stop has its answer: the held ask is asked again")
  assert.equal(asks.whenClear(), null)
})

test("browser consent starts a live ask in a hidden window and parks again when the live run ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const visibility = new EventTarget()
  let visibilityState = "hidden"
  const listeners = {
    get visibilityState() { return visibilityState },
    addEventListener: (type: "visibilitychange", listen: () => void) => visibility.addEventListener(type, listen),
    removeEventListener: (type: "visibilitychange", listen: () => void) => visibility.removeEventListener(type, listen),
  }
  const asks: AbortSignal[] = []
  let idleReads = 0
  const watch = createCodevalancheDesktopBrowserConsentWatch({
    fetchPending: async () => { idleReads += 1; return [] },
    decide: async () => true,
    startPoll: (task) => startVisibleCompletionScheduledBrowserPoll(task, 5_000, { visibility: listeners }),
    startLivePoll: (task: () => Promise<void>) => startCompletionScheduledBrowserPoll(task, 5_000),
    waitForChange: async ({ signal }) => {
      asks.push(signal)
      await heldUntilLetGo(signal)
      return null
    },
  })

  const releasePanel = watch.retain("ws_1")
  t.after(releasePanel)
  await settle()
  assert.equal(idleReads, 0)
  const releaseLive = watch.retain("ws_1", { live: true })
  t.after(releaseLive)
  await settle()
  assert.equal(asks.length, 1, "a live run must receive browser questions even when it starts hidden")
  assert.equal(asks[0].aborted, false)

  releaseLive()
  await settle()
  assert.equal(asks[0].aborted, true)
  t.mock.timers.tick(10_000)
  await settle()
  assert.equal(asks.length, 1)
  assert.equal(idleReads, 0)

  visibilityState = "visible"
  visibility.dispatchEvent(new Event("visibilitychange"))
  await settle()
  assert.equal(idleReads, 1)
})
