import assert from "node:assert/strict"
import test from "node:test"

import {
  createAgentChatWorkingRunReader,
  resolveAgentChatRunActivity,
} from "../app/studio/_components/containers/agentChatRunActivity.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"

const projection = (status: string, runId = "run-1") => ({ status, runId } as unknown as CodevalancheAgentStudioProjection)

/**
 * F05: run status lived in three places that could disagree, and different call
 * sites combined different subsets of them.
 */

test("a live desktop run is running even when every local signal says idle", () => {
  // THE defect. After a reload the reducer flag is false and the registry is
  // empty — both are lost — while the desktop is still executing. The polling
  // site knew this; the site feeding the composer did not, so the user saw an
  // idle composer for a busy conversation, could submit a second run into it,
  // and had nothing for Stop to stop.
  for (const status of ["running", "running_external_agent", "waiting_user_input", "cancel_requested"]) {
    const activity = resolveAgentChatRunActivity({
      optimisticLocal: false,
      inFlightRequest: false,
      desktopProjection: projection(status),
    })
    assert.equal(activity.isRunning, true, `${status} is an active run`)
    assert.equal(activity.source, "desktop_projection")
  }
})

test("a request this tab owns counts before the desktop has published anything", () => {
  // The opposite gap: between submit and the first projection there is no
  // durable record yet. Requiring the projection would make the composer idle
  // for that whole window.
  const activity = resolveAgentChatRunActivity({
    optimisticLocal: false,
    inFlightRequest: true,
    desktopProjection: null,
  })
  assert.equal(activity.isRunning, true)
  assert.equal(activity.source, "in_flight_request")
})

test("the optimistic flag still counts, and is named as the weakest source", () => {
  const activity = resolveAgentChatRunActivity({
    optimisticLocal: true,
    inFlightRequest: false,
    desktopProjection: null,
  })
  assert.equal(activity.isRunning, true)
  assert.equal(activity.source, "optimistic_local")
})

test("the engine settles the same run while a distinct successor keeps its admission", () => {
  const localActivity = { optimisticLocal: true, inFlightRequest: true }
  for (const status of ["finished", "failed", "cancelled", "external_diff_decided"]) {
    const desktopProjection = projection(status)
    const settled = resolveAgentChatRunActivity({
      ...localActivity,
      inFlightRunId: "run-1",
      desktopProjection,
    })
    assert.equal(settled.isRunning, false, status)
    assert.equal(settled.source, "idle")
  }

  for (const inFlightRunId of ["run-2", null]) {
    const successor = resolveAgentChatRunActivity({
      ...localActivity,
      inFlightRunId,
      desktopProjection: projection("finished"),
    })
    assert.equal(successor.isRunning, true)
    assert.equal(successor.source, "in_flight_request")
  }
})

test("everything quiet is idle, and says so", () => {
  const activity = resolveAgentChatRunActivity({
    optimisticLocal: false,
    inFlightRequest: false,
    desktopProjection: projection("finished"),
  })
  assert.equal(activity.isRunning, false)
  assert.equal(activity.source, "idle")
})

test("the engine's terminal turn stays idle after the local request unregisters", () => {
  for (const status of ["finished", "failed", "cancelled"]) {
    const activity = resolveAgentChatRunActivity({
      optimisticLocal: true,
      inFlightRequest: false,
      inFlightRunId: null,
      desktopProjection: projection(status),
    })
    assert.deepEqual(activity, { isRunning: false, source: "idle" }, status)
  }
})

test("the source is never 'idle' while isRunning is true, and never a source while false", () => {
  // The two fields must not be able to contradict each other; a caller that
  // trusts one and logs the other would otherwise report nonsense.
  for (const optimisticLocal of [true, false]) {
    for (const inFlightRequest of [true, false]) {
      for (const status of ["running", "finished", "failed", "waiting_user_input"]) {
        const a = resolveAgentChatRunActivity({
          optimisticLocal,
          inFlightRequest,
          desktopProjection: projection(status),
        })
        assert.equal(a.isRunning, a.source !== "idle", `${optimisticLocal}/${inFlightRequest}/${status}`)
      }
    }
  }
})

test("the live reader waits for the exact local admission, hides an unsettled handoff, and follows the scoped motor", () => {
  const conversationKey = "fixture:thread"
  let isCurrent = true
  let ownsRequest = true
  let admittedRunId: string | null = null
  let handoffRunId: string | null = null
  let confirmed = projection("running", "run-precedent")
  const read = createAgentChatWorkingRunReader({
    conversationKey,
    isCurrent: () => isCurrent,
    readPendingHandoffRunId: () => handoffRunId,
    activeStudioRunRegistry: {
      isActive: (key) => key === conversationKey && ownsRequest,
      getServerRunId: (key) => key === conversationKey ? admittedRunId : null,
    },
    getConversationChatState: () => ({ isRunningAgent: false }),
    readDesktopAgentProjection: (key) => key === conversationKey ? confirmed : null,
  })
  assert.deepEqual(read(), { isRunning: true, runId: null })
  confirmed = { ...projection("running", "run-precedent"), nativeRunStatus: "running" }
  assert.deepEqual(read(), { isRunning: true, runId: null }, "even a native read cannot retarget a pending admission")
  confirmed = projection("running", "run-precedent")
  admittedRunId = "run-current"
  assert.deepEqual(read(), { isRunning: true, runId: "run-current" })
  handoffRunId = "run-handoff"
  assert.deepEqual(read(), { isRunning: true, runId: null })
  handoffRunId = null
  confirmed = projection("failed", "run-current")
  assert.deepEqual(read(), { isRunning: false, runId: null })
  ownsRequest = false
  admittedRunId = null
  confirmed = projection("running", "run-native")
  assert.deepEqual(read(), { isRunning: true, runId: "run-native" })
  isCurrent = false
  assert.deepEqual(read(), { isRunning: false, runId: null })
})
