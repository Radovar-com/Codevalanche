// A message on its way to the queue while the person opens another conversation, and perhaps comes back.
// The queue of A answers under this test's control: the page moves exactly at each request, one order at a time.
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { chromium, type Page } from "@playwright/test"
import { build } from "esbuild"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

const draft = { ...createAgentChatSubmitFixture().draft, id: "cq_own", workspaceId: "w", conversationId: "A", body: "for conversation A" }

type Server = { known: boolean; moved: "no" | "with-queue" | "without-queue" }

async function openPage(t: TestContext) {
  const bundle = await build({
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { useAgentChatQueueAuthority } from "./app/studio/_components/containers/agentChatQueueAuthorityHook"
      import { noteAgentChatPersonStop } from "./app/studio/_components/containers/agentChatReturnedFollowUp"
      const draft = ${JSON.stringify(draft)}
      let root, held, authority = "one"
      function Chat({ id }) {
        const queue = useAgentChatQueueAuthority({ workspaceId: "w", conversationId: id, authorityKey: authority, applySnapshot: () => {}, onRefused: reason => log.push("notice " + reason) })
        if (id === "A") held ??= queue
        return null
      }
      const open = id => { log.push("open " + id); flushSync(() => root.render(<Chat id={id} />)) }
      let log = []
      window.run = async ({ known, moved, leaveAt, returnAt, stopAt, renewAt, loses, repeated, stopFirst }) => {
        log = []; held = undefined; authority = "one"
        root?.unmount(); root = createRoot(document.querySelector("#root"))
        const rows = { A: [], B: [] }, taken = new Set(), sequence = { A: known ? 4 : 0, B: 7 }
        let sending = false, count = 0, late = moved !== "no"
        const snapshot = id => ({ workspaceId: "w", conversationId: id, queueGeneration: "pqg_" + id, sequence: sequence[id], rows: [], claims: [], steering: [] })
        const answer = (body, id) => {
          if (body.payload.conversationId !== id) return Response.json({ ok: false, reason: "conversation_scope_mismatch" }, { status: 422 })
          if (taken.has(body.idempotencyKey)) return Response.json({ ok: true, snapshot: snapshot(id) })
          if (late) { late = false; sequence[id] += 1
            return Response.json({ ok: false, reason: "stale_sequence", ...(moved === "with-queue" ? { snapshot: snapshot(id) } : {}) }, { status: 409 }) }
          if (body.expectedSequence !== sequence[id]) return Response.json({ ok: false, reason: "stale_sequence", snapshot: snapshot(id) }, { status: 409 })
          taken.add(body.idempotencyKey); sequence[id] += 1; rows[id].push(body.payload.body)
          return Response.json({ ok: true, snapshot: snapshot(id) })
        }
        window.fetch = async (target, init) => {
          const url = new URL(target, location.href), post = init?.method === "POST"
          const body = post ? JSON.parse(String(init.body)) : null
          const id = post ? body.conversationId : url.searchParams.get("conversationId")
          if (!sending) { if (!known) await new Promise(() => {}); return Response.json({ ok: true, snapshot: snapshot(id) }) }
          const at = count++
          log.push(at + " " + (post ? "POST " : "GET ") + id)
          const reply = post ? answer(body, id) : null
          if (at === stopAt) { log.push("stop"); noteAgentChatPersonStop("w:A"); sequence.A += 1 }
          if (at === renewAt) { authority = "two"; open("A") }
          if (at === leaveAt) open("B")
          if (at === returnAt) open("A")
          await new Promise(done => setTimeout(done, 1))
          if (post && at === loses) throw new TypeError("Failed to fetch")
          return reply ?? Response.json({ ok: true, snapshot: snapshot(id) })
        }
        open("A")
        await new Promise(done => setTimeout(done, 5))
        sending = true
        const result = await held.enqueue(draft, "back", { repeated, ...(stopFirst ? { stopsAtSend: -1 } : {}) }).catch(error => String(error))
        root.unmount(); root = undefined
        return { result, rows, log }
      }
    ` },
  })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/")
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  return page as Page
}

test("a message joins its own conversation's queue once, whenever the person leaves and comes back", async t => {
  const page = await openPage(t)
  const wrong: string[] = []
  let orders = 0
  for (const known of [true, false]) for (const moved of ["no", "with-queue", "without-queue"] as Server["moved"][]) {
    for (let leaveAt = 0; leaveAt < 5; leaveAt += 1) for (let returnAt = leaveAt; returnAt < 9; returnAt += 1) {
      const seen = await page.evaluate(input => (window as any).run(input), { known, moved, leaveAt, returnAt: returnAt === leaveAt ? -1 : returnAt })
      orders += 1
      if (seen.result !== true || seen.rows.A.length !== 1 || seen.rows.B.length || seen.log.some((line: string) => line.endsWith("POST B") || line.startsWith("notice"))) {
        wrong.push(`${known ? "known" : "unknown"} queue, moved ${moved}: ${seen.result} | ${seen.log.join(", ")}`)
      }
    }
  }
  assert.ok(orders > 100)
  assert.deepEqual([...new Set(wrong)], [])
})

test("a message sent before Stop is not offered to the queue after it, wherever the person went", async t => {
  const page = await openPage(t)
  const wrong: string[] = []
  let withheld = 0
  for (const known of [true, false]) for (const moved of ["no", "with-queue", "without-queue"] as Server["moved"][]) {
    // -1: they never leave; `renewAt`: the settings change in the same conversation.
    for (let stopAt = 0; stopAt < 4; stopAt += 1) for (let leaveAt = -1; leaveAt < 4; leaveAt += 1) for (const step of [0, 1, 2, 3]) for (const renews of [false, true]) {
      if (renews && leaveAt === -1) continue
      const seen = await page.evaluate(input => (window as any).run(input), { known, moved, stopAt,
        ...(renews ? { renewAt: leaveAt } : { leaveAt, returnAt: leaveAt < 0 || step === 0 ? -1 : leaveAt + step }) })
      const stop = seen.log.indexOf("stop")
      const after = stop < 0 ? [] : seen.log.slice(stop + 1)
      if (seen.rows.A.length === 0) withheld += 1
      if (after.some((line: string) => line.includes("POST")) || seen.rows.B.length || seen.result !== (seen.rows.A.length === 1)) {
        wrong.push(`${known ? "known" : "unknown"} queue, moved ${moved}: ${seen.result} | ${seen.log.join(", ")}`)
      }
    }
  }
  assert.ok(withheld > 0)
  assert.deepEqual([...new Set(wrong)], [])
})

test("a message whose answer was lost is never called refused because of a later Stop", async t => {
  const page = await openPage(t)
  for (const known of [true, false]) for (const leaveAt of [-1, 0, 1, 2]) for (const stopAt of [0, 1, 2, 3, 4]) {
    const seen = await page.evaluate(input => (window as any).run(input), { known, moved: "no", leaveAt, returnAt: -1, stopAt, loses: known ? 0 : 1 })
    if (seen.rows.A.length) assert.notEqual(seen.result, false, `${known}: ${seen.log.join(", ")}`)
    assert.deepEqual(seen.rows.B, [])
  }
  // Sent again under its own identity: the queue may hold it already, so nobody can say it was refused.
  const again = await page.evaluate(() => (window as any).run({ known: false, moved: "no", leaveAt: -1, returnAt: -1, stopAt: 0, repeated: true }))
  assert.match(String(again.result), /Error/)
})

test("a Stop between Send and the queue counts too", async t => {
  const seen = await (await openPage(t)).evaluate(() => (window as any).run({ known: true, moved: "no", leaveAt: -1, returnAt: -1, stopAt: -1, stopFirst: true }))
  assert.deepEqual([seen.result, seen.rows.A], [false, []])
})
