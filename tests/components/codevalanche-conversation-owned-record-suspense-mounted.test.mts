import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const source = `
import React, { startTransition, useLayoutEffect, useState } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import {
  buildStudioConversationAuthorityProjectionKey, useStudioConversationOwnedRecord,
} from "@/app/studio/_components/containers/studioConversationProjectionState"

const key = (id) => buildStudioConversationAuthorityProjectionKey("workspace:" + id, "fixture-account")
const fixture = window.__fixture = { renders: { A: 0, B: 0 } }
let resolveB
let blocked = true
const pendingB = new Promise(resolve => { resolveB = resolve })
fixture.reveal = () => { blocked = false; resolveB() }

function Projection({ id }) {
  const { value, write, read } = useStudioConversationOwnedRecord(key(id))
  fixture.renders[id] += 1
  useLayoutEffect(() => {
    fixture.publish = (target, seq, status) => flushSync(() => write(key(target), {
      runId: "run-" + target, nativeSnapshotSeq: seq, nativeRunStatus: status, status,
    }))
    fixture.read = (target) => read(key(target))?.nativeSnapshotSeq ?? null
  }, [write, read])
  if (id === "B" && blocked) throw pendingB
  return <output data-testid="projection" data-conversation={id}>
    {value ? [value.runId, value.nativeSnapshotSeq, value.nativeRunStatus].join(":") : "empty"}
  </output>
}

function App() {
  const [id, setId] = useState("A")
  fixture.navigate = () => startTransition(() => setId("B"))
  return <React.Suspense fallback={<p>Loading conversation</p>}><Projection id={id}/></React.Suspense>
}
createRoot(document.getElementById("root")).render(<App/>)
window.__ready = true
`

type TestWindow = Window & { __fixture: {
  renders: { A: number; B: number }
  publish: (id: "A" | "B" | "C", seq: number, status: "running" | "waiting_approval" | "finished") => void
  read: (id: "A" | "B" | "C") => number | null
  navigate: () => void
  reveal: () => void
} }

test("a suspended conversation transition keeps publishing the committed native projection", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: source })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const projection = page.getByTestId("projection")
  await projection.waitFor()
  await page.evaluate(() => (window as TestWindow).__fixture.publish("A", 1, "running"))
  assert.equal(await projection.textContent(), "run-A:1:running")

  const background = await page.evaluate(() => {
    const fixture = (window as TestWindow).__fixture
    const before = fixture.renders.A
    fixture.publish("B", 1, "running")
    fixture.publish("C", 1, "running")
    return { before, after: fixture.renders.A, storedB: fixture.read("B"), storedC: fixture.read("C") }
  })
  assert.equal(background.after, background.before, "background writes must not render A")
  assert.deepEqual([background.storedB, background.storedC], [1, 1])
  await page.evaluate(() => (window as TestWindow).__fixture.navigate())
  await page.waitForFunction(() => (window as TestWindow).__fixture.renders.B > 0, undefined, { timeout: 5_000 })
  assert.equal(await projection.getAttribute("data-conversation"), "A")
  assert.equal(await projection.textContent(), "run-A:1:running")

  const storedA = await page.evaluate(() => {
    const fixture = (window as TestWindow).__fixture
    fixture.publish("A", 2, "waiting_approval")
    return fixture.read("A")
  })
  assert.equal(storedA, 2, "the native update reached the conversation store")
  assert.equal(await projection.getAttribute("data-conversation"), "A")
  assert.equal(await projection.textContent(), "run-A:2:waiting_approval")

  await page.evaluate(() => (window as TestWindow).__fixture.publish("B", 2, "finished"))
  assert.equal(await projection.textContent(), "run-A:2:waiting_approval")
  await page.evaluate(() => (window as TestWindow).__fixture.reveal())
  await page.getByText("run-B:2:finished", { exact: true }).waitFor({ timeout: 5_000 })
  assert.equal(await projection.getAttribute("data-conversation"), "B")
  assert.deepEqual(errors, [])
})
