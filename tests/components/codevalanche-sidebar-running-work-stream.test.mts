import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheRunningWorkSnapshotState } from "../../app/studio/_components/codevalancheStudioEngineState.ts"
import type { CodevalancheStudioSidebarTransientState } from "../../app/studio/_components/codevalancheStudioSidebarRowActivity.ts"
import type { CodevalancheRunningWorkItem } from "../../lib/agent/codevalancheAgentRunningWork.ts"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

type LocalMarks = Readonly<Record<string, CodevalancheStudioSidebarTransientState>>

function fixture(t: test.TestContext, stream: boolean) {
  const host = createHookHost()
  t.after(() => host.dispose())
  let scope: string | null = "synthetic-session"
  let projection: CodevalancheRunningWorkSnapshotState = {
    items: [], clock: { serverNowMs: 1, fetchedAtClientMs: 1 }, loaded: true, error: null, sessionScope: scope,
  }
  let reads = 0
  let confirmations = 0
  const answers = new Set<(items: readonly CodevalancheRunningWorkItem[]) => void>()
  const { useCodevalancheStudioSidebarLiveRuns: useSidebar } = loadWholeModule("app/studio/_components/useCodevalancheStudioSidebarLiveRuns.ts", {
    react: { ...host.react, useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() },
    "@/lib/codevalanche/session/codevalancheSessionStore": {
      subscribeToCodevalancheSession: () => () => {}, getCodevalancheSessionSnapshot: () => ({ session: null }),
    },
    "@/lib/desktop/notifications/notificationStateRead": { notificationSessionScope: () => scope },
    "./useCodevalancheRunningWork": {
      CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS: 15_000,
      readCurrentRunningWorkSnapshot: () => projection,
      runningWorkStreamEnabled: stream,
      refreshCodevalancheRunningWork: () => { reads++; return Promise.resolve() },
      retainCodevalancheRunningWorkAbsenceConfirmation: () => { confirmations++; return () => {} },
      subscribeCodevalancheRunningWork: () => () => {},
      subscribeCodevalancheRunningWorkAnswers: (answer: (items: readonly CodevalancheRunningWorkItem[]) => void) => {
        answers.add(answer)
        return () => { answers.delete(answer) }
      },
    },
  })

  return {
    render(marks: LocalMarks): ReturnType<typeof import("../../app/studio/_components/useCodevalancheStudioSidebarLiveRuns.ts")["useCodevalancheStudioSidebarLiveRuns"]> {
      host.render(() => useSidebar(marks))
      return host.render(() => useSidebar(marks))
    },
    receive(items: CodevalancheRunningWorkItem[], from = scope) {
      projection = { ...projection, items, sessionScope: from }
      for (const answer of answers) answer(items)
    },
    changeScope(next: string | null) { scope = next },
    sideEffects: () => ({ reads, confirmations }),
  }
}

function runningRow(conversationId: string): CodevalancheRunningWorkItem {
  return {
    runId: `run-${conversationId}`, origin: "conversation", automationId: null, status: "running", summary: "Synthetic run",
    workspaceId: "synthetic-workspace", workspaceRoot: null, workspaceRootRef: null, conversationId,
    engineLabel: null, startedAt: null, elapsedMs: null, lastEventAgeMs: null, liveness: "live",
    rescuedByWorkerLease: false, needsAttention: null, attentionId: null, currentActivity: null, currentStepTitle: null,
    activeChildCount: 0, childCount: 0, cancelRequested: false, lastTs: "", lastSeq: 1,
  }
}

test("one authorized stream image retires A while B is still awaiting admission", t => {
  const sidebar = fixture(t, true)
  const first = { a: "running" } as const
  const marks = { a: "running", b: "running" } as const
  assert.deepEqual(sidebar.render(first).transientStates, first)
  sidebar.receive([runningRow("a")])
  assert.deepEqual(sidebar.render(marks).transientStates, marks)

  sidebar.receive([])
  const settled = sidebar.render(marks)
  assert.deepEqual(settled.transientStates, { b: "running" }, "one authorized image after A is enough")
  assert.equal(settled.liveRunKeys.size, 0)
  assert.deepEqual(sidebar.sideEffects(), { reads: 0, confirmations: 0 })
})

test("pre-admission survives empty stream images, including a new local send after a settled run", t => {
  const sidebar = fixture(t, true)
  const marks = { a: "running" } as const
  sidebar.render(marks)
  for (let i = 0; i < 2; i++) sidebar.receive([])
  assert.deepEqual(sidebar.render(marks).transientStates, marks, "absence before admission is normal")

  sidebar.receive([runningRow("a")])
  sidebar.render(marks)
  sidebar.receive([])
  assert.deepEqual(sidebar.render(marks).transientStates, {})
  sidebar.render({ a: "completed" })
  sidebar.render(marks)
  sidebar.receive([])
  assert.deepEqual(sidebar.render(marks).transientStates, marks, "a later local send has its own admission")
  assert.deepEqual(sidebar.sideEffects(), { reads: 0, confirmations: 0 })
})

test("only this session can retire a mark previously confirmed in its current store image", t => {
  const sidebar = fixture(t, true)
  const marks = { a: "running" } as const
  sidebar.receive([runningRow("a")])
  assert.deepEqual(sidebar.render(marks).transientStates, marks, "mount reads an already confirmed running row")
  sidebar.receive([], "synthetic-other-session")
  assert.deepEqual(sidebar.render(marks).transientStates, marks)
  sidebar.receive([])
  assert.deepEqual(sidebar.render(marks).transientStates, {})
  sidebar.changeScope("synthetic-next-session")
  sidebar.receive([])
  assert.deepEqual(sidebar.render(marks).transientStates, marks, "the former account's receipt cannot disown this mark")
})

test("the disabled stream keeps the two-answer rule and the existing absence confirmation", t => {
  const sidebar = fixture(t, false)
  const marks = { a: "running" } as const
  sidebar.render(marks)
  sidebar.receive([runningRow("a")])
  sidebar.render(marks)
  sidebar.receive([])
  assert.deepEqual(sidebar.render(marks).transientStates, marks, "the first poll answer may race admission")
  sidebar.receive([])
  assert.deepEqual(sidebar.render(marks).transientStates, {}, "the second answer removes the legacy mark")
  assert.ok(sidebar.sideEffects().confirmations > 0)
  sidebar.render({ a: "completed" })
  assert.equal(sidebar.sideEffects().reads, 1, "local completion still refreshes in legacy mode")
})
