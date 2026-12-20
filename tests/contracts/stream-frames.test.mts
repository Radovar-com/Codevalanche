// Ș3 (28 Nov 2026): the frames the engine pushes on the two open streams a
// screen keeps outside the agent run (state notifications, projects
// attention) are the frames the screen's reader accepts. The frame is taken
// from the Rust that writes it and fed to the real client. A field or a source
// renamed on one side alone turns this red. Before, the state stream dropped
// silently to polling, and attention hints were ignored, so the waiting
// block never refreshed.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createStateNotificationClient, STATE_SOURCES } from "../../lib/desktop/notifications/stateNotificationClient.ts"
import { createCodevalancheStudioProjectsAttentionStore } from "../../app/studio/_components/codevalancheStudioProjectsAttentionStore.ts"

const root = new URL("../../", import.meta.url)
const rust = (path: string) => readFileSync(new URL(path, root), "utf8")
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

/** The keys of the `json!({...})` literal that the Rust writes as `data: {name}` right after it. */
function frameKeys(source: string, writes: RegExp): string[] {
  const at = source.search(writes)
  assert.ok(at >= 0, `the Rust still writes the frame (${writes})`)
  const before = source.slice(0, at)
  const literal = before.slice(before.lastIndexOf("json!({")).match(/^json!\(\{([^}]*)\}\)/u)?.[1]
  assert.ok(literal, "the frame is a json! literal just before it is written")
  return [...literal.matchAll(/"([A-Za-z]+)"\s*:/gu)].map(match => match[1]!)
}

const STATE = rust("desktop/src-tauri/src/proxy/state_notifications.rs")

test("state notifications: the engine announces exactly the sources the screens listen to", () => {
  const declared = STATE.match(/pub const SOURCES: \[&str; SOURCE_COUNT\] = \[([^\]]*)\]/u)?.[1]
  assert.ok(declared, "SOURCES is declared in state_notifications.rs")
  const sources = [...declared.matchAll(/"([^"]+)"/gu)].map(match => match[1])
  assert.deepEqual(sources, [...STATE_SOURCES], "a source only one side knows makes the screen drop the stream and fall back to polling")
})

test("state notifications: a frame the engine writes is one the screen accepts, for every kind it sends", () => {
  const keys = frameKeys(STATE, /Frame::data\(Bytes::from\(format!\("data: \{wire\}/u)
  assert.deepEqual(keys.sort(), ["epoch", "sequence", "sources", "type"])
  const kindLine = STATE.match(/let kind = if [^\n]*/u)?.[0]
  assert.ok(kindLine, "the Rust still picks the frame kind in one line")
  const kinds = [...kindLine.matchAll(/\{ "([a-z]+)" \}/gu)].map(match => match[1]!)
  assert.deepEqual([...new Set(kinds)].sort(), ["change", "heartbeat", "ready"], "the engine's frame kinds are read from the Rust")

  let deliver: (data: string) => void = () => {}
  const timers: unknown[] = []
  const client = createStateNotificationClient({
    enabled: true,
    connect: handlers => { deliver = handlers.message; return () => {} },
    schedule: () => { const handle = {}; timers.push(handle); return handle },
    cancel: () => {},
  })
  const changed: string[] = []
  for (const source of STATE_SOURCES) client.subscribe(source, () => changed.push(source))
  const frame = (type: string, sequence: number, sources: string[]) =>
    JSON.stringify(Object.fromEntries(keys.map(key => [key, { type, epoch: "epoch-1", sequence, sources }[key]])))
  deliver(frame("ready", 1, []))
  assert.equal(client.healthy(), true, "the screen trusts the stream after the engine's ready frame")
  changed.length = 0
  deliver(frame("heartbeat", 2, []))
  assert.equal(client.healthy(), true)
  deliver(frame("change", 3, [...STATE_SOURCES]))
  assert.equal(client.healthy(), true)
  assert.deepEqual(changed.sort(), [...STATE_SOURCES].sort(), "every source the engine names refreshes its screen")

  const revisionKey = STATE.match(/wire\["(journalVerificationRevision)"\]/u)?.[1]
  assert.equal(revisionKey, "journalVerificationRevision")
  const revision = "fe1fd6ac-acde-4576-96b4-36764c07dbf2"
  const verified: Array<string | undefined> = []
  client.subscribe("journal-ready", (_sources, acceptedRevision) => { verified.push(acceptedRevision) })
  deliver(JSON.stringify({ ...JSON.parse(frame("change", 4, ["journal-ready"])), [revisionKey!]: revision }))
  assert.deepEqual(verified, [revision])
})

const MISSIONS = rust("desktop/src-tauri/src/native_route_extensions/missions.rs")

test("projects attention: a hint the engine streams makes the waiting block read again", async () => {
  const keys = frameKeys(MISSIONS, /StreamFrame::Data\(format!\("data: \{frame\}/u)
  assert.deepEqual(keys.sort(), ["materializationRevision", "registryRevision"])
  const descriptor = { scopeKey: "missions:ws:coor", workspaceId: "ws", conversationId: "coor",
    readUrl: "/api/codevalanche/workspaces/ws/projects/attention?conversationId=coor",
    streamUrl: "/api/codevalanche/workspaces/ws/projects/attention/stream?conversationId=coor", materializationRevision: 0 }
  let push: (text: string) => void = () => {}
  const reads: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    if (url === descriptor.streamUrl) {
      const body = new ReadableStream<Uint8Array>({ start(controller) { push = text => controller.enqueue(new TextEncoder().encode(text)) } })
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    reads.push(url)
    return Response.json({ ok: true, registryRevision: reads.length, materializationRevision: reads.length, blocks: [] })
  }) as typeof fetch
  try {
    const store = createCodevalancheStudioProjectsAttentionStore(descriptor)
    const release = store.subscribe(() => {})
    await settle(); await settle()
    const before = reads.length
    assert.ok(before >= 1, "the block reads once when it opens")
    const revision = before + 5
    push(`: keepalive\n\n`)
    push(`data: ${JSON.stringify(Object.fromEntries(keys.map(key => [key, revision])))}\n\n`)
    await settle(); await settle(); await settle()
    assert.ok(reads.length > before, "the engine's hint makes the block read again")
    release()
  } finally { globalThis.fetch = original }
})
