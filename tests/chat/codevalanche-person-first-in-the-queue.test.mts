/**
 * 23 Dec 2026: Send, an answer to a request and Stop leave the window at once,
 * and in the order they were pressed. The transport is the browser's: six
 * connections, the rest wait by priority, then in order.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheHeldAsks } from "../../lib/client-runtime/codevalancheHeldAsks.ts"
import {
  answerCodevalancheAgentElicitation, answerCodevalancheAgentUserQuestion, approveCodevalancheAgentRun,
  rejectCodevalancheAgentRunApproval, requestCodevalancheAgentRunCancel,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { requestCodevalancheStudioProjectsAction } from "../../app/studio/_components/codevalancheStudioProjectsSettingsModel.ts"
import { decideCodevalancheDesktopBrowserConsentViaApi } from "../../lib/desktop/codevalancheDesktopBrowserDataClient.ts"

const settle = async (turns = 10) => { for (let i = 0; i < turns; i += 1) await new Promise<void>(resolve => setImmediate(resolve)) }

function browser() {
  const rank = { high: 2, auto: 1, low: 0 }
  const queue: { rank: number; go: () => void }[] = []
  const reached: string[] = []
  let busy = 0
  const next = () => {
    while (busy < 6 && queue.length > 0) {
      const best = queue.reduce((at, entry, i) => entry.rank > queue[at]!.rank ? i : at, 0)
      busy += 1
      queue.splice(best, 1)[0]!.go()
    }
  }
  const request = async (label: string, priority: keyof typeof rank, answer: () => Promise<Response>) => {
    await new Promise<void>(go => { queue.push({ rank: rank[priority], go }); next() })
    reached.push(label)
    try { return await answer() } finally { busy -= 1; next() }
  }
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    const label = url.endsWith("/cancel") ? "stop" : url.endsWith("/approve") ? body.grant === "deny" ? "deny" : "allow"
      : url.endsWith("/question") ? "answer" : url.endsWith("/runs") ? `send ${body.acceptedPrompt}`
      : url.endsWith("/projects") ? body.action : "site"
    return request(label, init?.priority ?? "auto", async () => Response.json({ ok: false, requestId: "r", error: "refused_by_the_fixture" }, { status: 409 }))
  }) as never
  return { request, fetchImpl, reached }
}

/** Six connections taken: four streams, and two held asks that let go when asked. */
function fill(app: ReturnType<typeof browser>, held: number) {
  const releases: (() => void)[] = []
  for (let i = 0; i < 6; i += 1) {
    const done = Promise.withResolvers<Response>()
    const letGo = () => done.resolve(new Response())
    if (i < held) codevalancheHeldAsks.hold(letGo)
    releases.push(letGo)
    void app.request(`held ${i}`, "auto", () => done.promise)
  }
  return () => releases.forEach(release => release())
}

const send = (app: ReturnType<typeof browser>, prompt: string) => startCodevalancheAgentStudioExternalRun({
  workspaceRoot: "C:/repo", workspaceId: "w", conversationId: "c", admissionKey: `press-${prompt}`, prompt, fetchImpl: app.fetchImpl,
}).catch(() => null)

/** The Coordinator's actions take the page's own fetch. */
async function coordinator(app: ReturnType<typeof browser>, action: string, options?: { background: boolean }) {
  const own = globalThis.fetch
  globalThis.fetch = app.fetchImpl
  try { return await requestCodevalancheStudioProjectsAction("w", { action }, options).catch(() => null) } finally { globalThis.fetch = own }
}

const presses: Record<string, (app: ReturnType<typeof browser>) => Promise<unknown>> = {
  "send hello": app => send(app, "hello"),
  allow: app => approveCodevalancheAgentRun({ runId: "r", approvalId: "a", scope: "fs.write" } as never, app.fetchImpl),
  deny: app => rejectCodevalancheAgentRunApproval({ runId: "r", approvalId: "a", scope: "fs.write" } as never, app.fetchImpl),
  answer: app => answerCodevalancheAgentUserQuestion({ runId: "r", requestId: "q", answers: {} } as never, app.fetchImpl),
  site: app => decideCodevalancheDesktopBrowserConsentViaApi({ requestId: "s", decision: "allow_once" }, app.fetchImpl),
  stop: app => requestCodevalancheAgentRunCancel({ runId: "r" }, app.fetchImpl),
  answer_owner_question: app => coordinator(app, "answer_owner_question"),
}

for (const [label, press] of Object.entries(presses)) {
  test(`${label}: leaves at once when held asks have the connections, and gives them back`, async t => {
    const app = browser()
    t.after(fill(app, 2))
    await settle()
    const done = press(app)
    await settle()
    assert.equal(app.reached.at(-1), label)
    await done
    assert.equal(codevalancheHeldAsks.whenClear(), null, "the held asks may come back")
  })
}

test("the page's own bookkeeping for a project does not go ahead of anything", async t => {
  const app = browser()
  const free = fill(app, 2)
  t.after(free)
  await settle()
  const done = coordinator(app, "visit_mark", { background: true })
  await settle()
  assert.equal(app.reached.length, 6)
  free()
  await done
  assert.equal(app.reached.at(-1), "visit_mark")
})

test("a form answered for a server goes the same way", async t => {
  const app = browser()
  t.after(fill(app, 1))
  await settle()
  await answerCodevalancheAgentElicitation({ runId: "r", requestId: "q", elicitation: { action: "decline" } } as never, app.fetchImpl)
  assert.equal(app.reached.at(-1), "answer")
})

test("what the person presses reaches the app before queued reads, in the order it was pressed", async () => {
  const app = browser()
  const free = fill(app, 0)
  await settle()
  void app.request("read", "low", async () => new Response())
  void app.request("change", "auto", async () => new Response())
  const all = [presses["send hello"]!(app), presses.stop!(app), send(app, "again"), presses.allow!(app), presses.stop!(app)]
  await settle()
  assert.equal(app.reached.length, 6, "every connection is taken by streams")
  free()
  await Promise.all(all)
  await settle()
  assert.deepEqual(app.reached.slice(6), ["send hello", "stop", "send again", "allow", "stop", "change", "read"],
    "a Stop pressed after a Send never reaches the app before it, nor a Send after a Stop")
})
