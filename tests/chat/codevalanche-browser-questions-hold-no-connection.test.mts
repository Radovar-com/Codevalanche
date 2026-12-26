/**
 * 23 Dec 2026: the browser's two questions (the person's yes for a site, the
 * agent's commands for a page) hold no connection while the page's shared
 * notification stream delivers. Measured before: with two agents the two held
 * asks and four streams took all six connections, and a permission card waited
 * 20 s in the browser's queue.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { createStateNotificationClient } from "../../lib/desktop/notifications/stateNotificationClient.ts"
import { openStateAnnouncements } from "../../lib/desktop/notifications/stateAnnouncements.ts"
import { createCodevalancheDesktopBrowserConsentWatch } from "../../lib/desktop/codevalancheDesktopBrowserConsentWatch.ts"
import { createCodevalancheEmbeddedBrowserWorker } from "../../app/studio/_components/useCodevalancheEmbeddedBrowserAgent.ts"
import { createCodevalancheStudioBrowserAgentActivity } from "../../app/studio/_components/codevalancheStudioBrowserAgentActivity.ts"
import { createCodevalancheHeldAsks } from "../../lib/client-runtime/codevalancheHeldAsks.ts"

const settle = async (turns = 30) => { for (let i = 0; i < turns; i += 1) await new Promise<void>(resolve => setImmediate(resolve)) }
const heldUntilLetGo = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  if (signal.aborted) reject(signal.reason)
  signal.addEventListener("abort", () => reject(signal.reason), { once: true })
})

function createStream() {
  let wire: { message(data: string): void; error(): void } | null = null
  let sequence = 0
  const send = (type: string, sources: string[] = []) => wire!.message(JSON.stringify({ type, epoch: "e", sequence: ++sequence, sources }))
  const client = createStateNotificationClient({ enabled: true, connect: handlers => { wire = handlers; return () => { wire = null } }, schedule: () => 0, cancel: () => {} })
  return { client, ready: () => send("ready"), change: (...sources: string[]) => send("change", sources), lose: () => wire!.error() }
}

function consentWatch(stream: ReturnType<typeof createStream>, t: { after(run: () => void): void }) {
  const asks: { waitMs: number; signal: AbortSignal }[] = []
  let pending: { id: string }[] = []
  let polling = true
  const watch = createCodevalancheDesktopBrowserConsentWatch({
    fetchPending: async () => [],
    decide: async () => true,
    heldAsks: createCodevalancheHeldAsks(),
    startPoll: task => { void (async () => { while (polling) { await task(); await settle(1) } })(); return () => { polling = false } },
    waitForChange: async ({ waitMs, signal }) => {
      asks.push({ waitMs, signal })
      if (waitMs > 0) await heldUntilLetGo(signal)
      return { requests: [...pending] as never, cursor: String(asks.length) }
    },
    announcements: onHealthy => openStateAnnouncements("browser-consent", onHealthy, stream.client),
  })
  const release = watch.retain("ws", { live: true })
  t.after(() => { polling = false; release() })
  return { watch, asks, ask: (id: string) => { pending = [{ id }] }, release }
}

test("a question is read when it is announced, and nothing is held", async t => {
  const stream = createStream()
  t.after(stream.client.subscribe("settings", () => {}))
  stream.ready()
  const { watch, asks, ask } = consentWatch(stream, t)
  await settle()
  assert.deepEqual(asks.map(a => a.waitMs), [0], "one short read, no held ask")
  stream.change("running", "browser-commands")
  await settle()
  assert.equal(asks.length, 1, "another source's change reads nothing")
  ask("q1")
  stream.change("browser-consent")
  await settle()
  assert.deepEqual(watch.read("ws").map(r => r.id), ["q1"])
  assert.deepEqual(asks.map(a => a.waitMs), [0, 0])
})

test("the held ask comes back while the stream is away and lets go when it returns", async t => {
  const stream = createStream()
  t.after(stream.client.subscribe("settings", () => {}))
  const { asks } = consentWatch(stream, t)
  await settle()
  assert.equal(asks.at(-1)!.waitMs, 25_000, "no stream yet: the ask is held as before")
  const held = asks.at(-1)!.signal
  stream.ready()
  await settle()
  assert.equal(held.aborted, true, "its connection is free")
  assert.equal(asks.at(-1)!.waitMs, 0)
  stream.lose()
  await settle()
  assert.equal(asks.at(-1)!.waitMs, 25_000, "the stream is gone: held again, nothing is missed")
})

test("a change announced during a read is read again, and a released project stops asking", async t => {
  const stream = createStream()
  t.after(stream.client.subscribe("settings", () => {}))
  stream.ready()
  let reads = 0
  let finish: (() => void) | null = null
  const watch = createCodevalancheDesktopBrowserConsentWatch({
    fetchPending: async () => [], decide: async () => true,
    startPoll: task => { void task(); return () => {} },
    waitForChange: async () => { reads += 1; await new Promise<void>(resolve => { finish = resolve }); return { requests: [], cursor: "c" } },
    announcements: onHealthy => openStateAnnouncements("browser-consent", onHealthy, stream.client),
  })
  const release = watch.retain("ws", { live: true })
  await settle()
  assert.equal(reads, 1)
  stream.change("browser-consent")
  await settle()
  assert.equal(reads, 1)
  finish!()
  await settle()
  assert.equal(reads, 2, "the change that came during the read is not lost")
  finish!()
  await settle()
  release()
  stream.change("browser-consent")
  await settle()
  assert.equal(reads, 2)
})

test("a queued command is taken when announced, one after another, and nothing is held", async t => {
  const stream = createStream()
  t.after(stream.client.subscribe("settings", () => {}))
  stream.ready()
  const waits: string[] = []
  const queue: string[] = []
  const done: string[] = []
  const worker = createCodevalancheEmbeddedBrowserWorker({
    activity: createCodevalancheStudioBrowserAgentActivity(), openPage: () => undefined, workspaceId: "ws", clientId: "c", heldAsks: createCodevalancheHeldAsks(),
    agent: async () => ({ ok: true, result: { tabs: [], screenshotSupported: false } }),
    announcements: onHealthy => openStateAnnouncements("browser-commands", onHealthy, stream.client),
    fetch: async (url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body))
        if (body.action === "complete") done.push(body.commandId)
        return Response.json({ ok: true })
      }
      const wait = new URL(url, "http://app").searchParams.get("waitMs")!
      waits.push(wait)
      if (wait !== "0") return heldUntilLetGo(init!.signal!)
      const id = queue.shift()
      return Response.json({ commands: id ? [{ id, workspaceId: "ws", request: { action: "list" } }] : [] })
    },
  })
  t.after(() => worker.dispose())
  await settle()
  worker.setRunActive(true)
  await settle()
  assert.deepEqual(waits, ["0"])
  queue.push("one", "two")
  stream.change("browser-commands")
  await settle(60)
  assert.deepEqual(done, ["one", "two"], "both commands, in order, once each")
  assert.deepEqual(new Set(waits), new Set(["0"]))
  const before = waits.length
  await settle(60)
  assert.equal(waits.length, before, "a quiet run asks nothing")
  stream.lose()
  await settle()
  assert.equal(waits.at(-1), "25000")
})
