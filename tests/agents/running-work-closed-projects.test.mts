import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// The list's answers, as every reader of it gets them.
let answer: (rows: unknown[]) => void = () => {}
mock.module(new URL("../../app/studio/_components/useCodevalancheRunningWork.ts", import.meta.url).href, { namedExports: {
  runningWorkStreamEnabled: false, readCurrentRunningWorkSnapshot: () => null, subscribeCodevalancheRunningWork: () => () => {},
  subscribeCodevalancheRunningWorkAnswers: (notify: typeof answer) => { answer = notify; return () => { answer = () => {} } },
} })

const settled = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)) }
/** A busy machine answers later: waits for what must come, at most ten seconds. */
const until = async (came: () => boolean) => {
  for (const end = Date.now() + 10_000; !came() && Date.now() < end;) await new Promise(resolve => setImmediate(resolve))
  await settled()
}

function overview(input: { working: boolean; questions?: string[]; conversationId?: string }) {
  const workers = [{ agentId: "a1", title: "Writer", conversationId: "c1", attempt: 1, runId: "r1", status: input.working ? "working" : "reported", previous: [] }]
  return { coordinatorConversationId: input.conversationId ?? "lead", threads: [], missionResult: { workers, counts: {} },
    ownerQuestions: (input.questions ?? []).map(requestId => ({ requestId, state: "open", question: `Question ${requestId}?`, recommended: 0,
      options: [{ label: "First", consequence: "The first way." }, { label: "Second", consequence: "The second way." }] })), tasks: [] }
}

async function setup(t: test.TestContext, first: unknown) {
  const engine = await import("../../app/studio/_components/codevalancheStudioEngineState.ts")
  const session = await import("../../lib/codevalanche/session/codevalancheSessionStore.ts")
  const { notificationSessionScope } = await import("../../lib/desktop/notifications/notificationStateRead.ts")
  const { observeRunningWorkResults } = await import("../../app/studio/_components/runningWorkResultNotifications.ts")
  const sent: Record<string, string>[] = [], state = { view: first, reads: 0 }
  for (const [name, value] of Object.entries({
    window: new EventTarget(),
    codevalancheDesktop: { notifications: { publish: async (request: Record<string, string>) => { sent.push(request); return { ok: true } } } },
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => saved ? void Object.defineProperty(globalThis, name, saved) : void Reflect.deleteProperty(globalThis, name))
  }
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/codevalanche/auth/session") return Response.json({ ok: true, session: { tenantId: "tenant", userId: "user-" + t.name } })
    if (path.includes("view=overview")) { state.reads++; return Response.json({ ok: true, view: state.view }) }
    return Response.json({ ok: false }, { status: 404 })
  })
  await session.refreshCodevalancheSession()
  assert.ok(notificationSessionScope())
  t.after(observeRunningWorkResults())
  t.after(() => session.resetCodevalancheSessionStoreForTesting())
  return { sent, state, runs: async (...rows: { runId: string; conversationId: string }[]) => {
    const items = rows.map(row => ({ ...row, workspaceId: "closed", liveness: "live", activeChildCount: 0, childCount: 0, needsAttention: null, attentionId: null }))
    engine.publishStudioEngineRunningWork({ ...engine.EMPTY_STUDIO_RUNNING_WORK, loaded: true, sessionScope: notificationSessionScope(), items } as unknown as Parameters<typeof engine.publishStudioEngineRunningWork>[0])
    answer(items)
    await settled()
  } }
}

test("a project not opened since the app started tells its Coordinator's question and its end, each once", async t => {
  const { sent, state, runs } = await setup(t, overview({ working: true, questions: ["before"] }))
  const lead = { runId: "lead-1", conversationId: "lead" }, worker = { runId: "r1", conversationId: "c1" }
  await runs(lead, worker)
  await until(() => state.reads > 0)
  assert.deepEqual(sent, [], "what already waited is not news")
  state.view = overview({ working: true, questions: ["before", "new"] })
  await runs(worker)
  await until(() => sent.length > 0)
  assert.deepEqual(sent.map(row => [row.event, row.workspaceId, row.conversationId, row.eventId]), [["question", "closed", "lead", "codevalanche-question:new"]])
  state.view = overview({ working: false })
  await runs()
  await until(() => sent.length > 1)
  assert.deepEqual(sent.slice(1).map(row => [row.event, row.workspaceId, row.conversationId]), [["finished", "closed", "lead"]])
  await runs({ runId: "chat", conversationId: "other" })
  await runs()
  assert.equal(sent.length, 2)
})

test("the same runs answered again read nothing", async t => {
  const { state, runs } = await setup(t, overview({ working: true }))
  await runs({ runId: "r1", conversationId: "c1" })
  await until(() => state.reads > 0)
  const reads = state.reads
  await runs({ runId: "r1", conversationId: "c1" })
  assert.ok(reads > 0)
  assert.equal(state.reads, reads)
})
