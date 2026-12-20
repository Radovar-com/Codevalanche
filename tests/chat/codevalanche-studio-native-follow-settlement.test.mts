import assert from "node:assert/strict"
import test from "node:test"

import { followAgentChatDesktopRunToTerminal } from "../../app/studio/_components/containers/agentChatDesktopRunFollow.ts"
import { resolveAgentChatRunActivity } from "../../app/studio/_components/containers/agentChatRunActivity.ts"
import { observeAgentChatWatchedRun, readAgentChatWatchedRun } from "../../app/studio/_components/containers/agentChatWatchedRunWiring.ts"
import { createStudioActiveRunRegistry } from "../../app/studio/_components/containers/useStudioRunController.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunStartedPayload } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentProtocolFetch } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { buildCodevalancheAgentRunEventsPage } from "../../lib/agent/codevalancheAgentRunEventsPage.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import { isCodevalancheAgentStudioRestoreDefinitive, restoreCodevalancheAgentStudioRun, restoreCodevalancheAgentStudioRunSince, startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { appendCodevalancheAgentStudioRunLedgerEvents, createCodevalancheAgentStudioRunEventLedger } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } from "../_helpers/codevalancheStudioSendFixture.mts"

const runId = "run_follow_files"
const workspace = { id: "fixture-workspace", rootRef: "local:C:/synthetic/workspace", conversationId: "fixture-conversation" }
const binding: NonNullable<CodevalancheAgentRunStartedPayload["nativeRunBinding"]> = {
  generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
  journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: "fixture-user",
  workspaceId: workspace.id, conversationId: workspace.conversationId,
  origin: "studio", admissionRequestId: "fixture-send", requestSha256: "a".repeat(64),
}

function journal(native: boolean): CodevalancheAgentEvent[] {
  const tool = { toolCallId: "tool_edit", capabilityId: "external_agent.run", providerId: "external-agent" }
  const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
    v: 1, runId, seq, ts: `2026-11-29T09:00:0${seq}.000Z`, kind, payloadV: 1, payload,
  })
  return [
    event(1, "run.started", {
      actor: { id: binding.userId, kind: "local_user" }, workspace, permissionSnapshot: [],
      ...(native ? { nativeRunBinding: binding, runtimeContractVersion: 1 } : {}),
    }),
    event(2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "Update the sample." } }),
    event(3, "tool.started", tool),
    event(4, "tool.exited", { ...tool, exitCode: 0 }),
    event(5, "tool.resolved", { ...tool, output: {
      worktreePath: "C:/synthetic/workspace", assistantMessage: "Updated the sample.", exitCode: 0,
      diffArtifact: { artifactId: "fixture-diff", format: "unified_diff", content: "diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-before\n+after\n" },
    } }),
    event(6, "external_diff.decided", {
      approvalId: "external_diff_tool_edit", toolCallId: tool.toolCallId, artifactId: "fixture-diff", decision: "approve",
      result: "applied", applied: true, disposedSandbox: false, changedPaths: ["sample.txt"], worktreePath: "C:/synthetic/workspace",
    }),
    event(7, "run.finished", { reason: "external_agent_conversation_completed" }),
  ]
}

async function followInterruptedSend(options: { native: boolean; fullRead?: boolean }) {
  const events = journal(options.native)
  const snapshots = [events.slice(0, 5), events.slice(0, 6), events]
  const requests: string[] = []
  let reads = 0
  const fetchImpl: CodevalancheAgentProtocolFetch = async (path, init) => {
    requests.push(path)
    if (path === studioRunsPath) {
      const prefix = events.slice(0, 3)
      return studioSendResponse([
        studioSendFrame("send_receipt", studioSendReceipt(init, runId, replayCodevalancheAgentRun(prefix))),
        ...prefix.map(event => studioSendFrame("agent_event", event)),
      ].join(""))
    }
    const url = new URL(path, "http://fixture")
    assert.equal(url.pathname, `${studioRunsPath}/${runId}/events`)
    const after = Number(url.searchParams.get("afterSeq") ?? 0)
    const snapshot = snapshots[reads++]!
    const state = replayCodevalancheAgentRun(snapshot)
    assert.equal(state.status, reads < 3 ? "running" : "finished")
    return Response.json({ requestId: "fixture-read", ok: true, runId, state, events: snapshot.filter(event => event.seq > after),
      ...(options.native && reads === 3 ? { nativeTerminalOutcome: "succeeded" } : {}) })
  }
  const send = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/synthetic/workspace", workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "Update the sample.", admissionKey: "fixture-send", fetchImpl,
  })
  assert.equal(send.transportLost, true)
  assert.ok(send.restoreSend)
  const statuses: string[] = []
  const nativeOutcomes: Array<string | undefined> = []
  const settledAt: number[] = []
  const outcome = await followAgentChatDesktopRunToTerminal({
    runId, isCurrent: () => true, sleep: async () => {}, maxAttempts: snapshots.length,
    restore: options.fullRead
      ? () => restoreCodevalancheAgentStudioRun({ runId, fetchImpl })
      : () => send.restoreSend!(() => {}),
    onProjection: projection => {
      statuses.push(projection.status)
      nativeOutcomes.push(projection.nativeTerminalOutcome)
    },
    onTerminal: () => settledAt.push(reads),
  })
  return { outcome, requests, settledAt, statuses, nativeOutcomes }
}

test("resuming an admitted native Send settles only when the engine finishes the run", async () => {
  const { outcome, requests, settledAt, statuses, nativeOutcomes } = await followInterruptedSend({ native: true })
  assert.equal(outcome, "terminal")
  assert.deepEqual(settledAt, [3])
  // P09 P7: the shown status keeps the engine's lifecycle: running until the engine finishes the run.
  assert.deepEqual(statuses, ["running", "running", "external_diff_decided"])
  assert.deepEqual(nativeOutcomes, [undefined, undefined, "succeeded"])
  assert.deepEqual(requests, [studioRunsPath, ...[3, 5, 6].map(after => `${studioRunsPath}/${runId}/events?afterSeq=${after}&pageVersion=1&pageSize=128`)])
})

test("a native full restore also waits through both file-change snapshots", async () => {
  const { outcome, settledAt, statuses, nativeOutcomes } = await followInterruptedSend({ native: true, fullRead: true })
  assert.equal(outcome, "terminal")
  assert.deepEqual(settledAt, [3])
  // P09 P7: the shown status keeps the engine's lifecycle: running until the engine finishes the run.
  assert.deepEqual(statuses, ["running", "running", "external_diff_decided"])
  assert.deepEqual(nativeOutcomes, [undefined, undefined, "succeeded"])
})

test("a run without native binding also settles only when the engine finishes it (P09 P7)", async () => {
  const { outcome, settledAt, statuses } = await followInterruptedSend({ native: false })
  assert.equal(outcome, "terminal")
  // The engine's state says running until its end; a diff the run produced no longer ends the turn early.
  assert.deepEqual(settledAt, [3])
  assert.deepEqual(statuses, ["running", "running", "external_diff_decided"])
})

test("a late not-found after engine recovery cannot dismiss a confirmed answer", { timeout: 5_000 }, async t => {
  const events = journal(true)
  const accepted = events.slice(0, 3)
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  const delivered: number[] = []
  const record = (entries: readonly CodevalancheAgentEvent[]) => delivered.push(...entries.map(event => event.seq))
  const requests: string[] = []
  const recoveryRequested = Promise.withResolvers<void>()
  const lateRefusal = Promise.withResolvers<Response>()
  const eventsPath = `${studioRunsPath}/${runId}/events`
  let reads = 0
  t.mock.method(globalThis, "fetch", async (path: string, init?: Parameters<CodevalancheAgentProtocolFetch>[1]) => {
    const url = new URL(path, "http://fixture")
    requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`)
    if (path === studioRunsPath) {
      return studioSendResponse([
        studioSendFrame("send_receipt", studioSendReceipt(init, runId, replayCodevalancheAgentRun(accepted))),
        ...accepted.map(event => studioSendFrame("agent_event", event)),
      ].join(""))
    }
    if (url.pathname === `${eventsPath}/stream`) {
      return studioSendResponse(events.slice(accepted.length).map(event => studioSendFrame("agent_event", event)).join("")
        + 'event: observe_end\ndata: {"reason":"settled"}\n\n')
    }
    assert.equal(url.pathname, eventsPath)
    if (++reads === 1) return Response.json({ requestId: "unavailable", ok: false, runId, error: "engine_unavailable" }, { status: 503 })
    if (reads === 2) {
      recoveryRequested.resolve()
      return lateRefusal.promise
    }
    const afterSeq = Number(url.searchParams.get("afterSeq"))
    const page = buildCodevalancheAgentRunEventsPage({ runId, events, afterSeq, pageSize: Number(url.searchParams.get("pageSize")) })
    assert.ok(page.ok)
    return Response.json({ requestId: "recovered", ok: true, runId, state: replayCodevalancheAgentRun(events),
      nativeTerminalOutcome: "succeeded", page: page.page })
  })

  const acceptEvent = (event: CodevalancheAgentEvent) => record(appendCodevalancheAgentStudioRunLedgerEvents(ledger, [event]).appended)
  const sent = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/synthetic/workspace", workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "Update the sample.", admissionKey: "fixture-send", onEvent: acceptEvent,
  })
  assert.equal(sent.runId, runId)
  assert.deepEqual(ledger.events, accepted)
  const read = () => readAgentChatWatchedRun({ ledger, onNewEvents: record })
  assert.equal((await read()).restoreState, "reconnecting")
  const stale = read()
  await recoveryRequested.promise

  const live = await observeAgentChatWatchedRun(runId)(ledger.events.length, acceptEvent, new AbortController().signal)
  assert.deepEqual(live, { kind: "settled" })
  assert.deepEqual(ledger.events, events)
  lateRefusal.resolve(Response.json({ requestId: "old-refusal", ok: false, runId, error: "run_not_found" }, { status: 404 }))
  const retired = await stale
  assert.equal(isCodevalancheAgentStudioRestoreDefinitive(retired.restoreState), false, "an older refusal cannot dismiss this run")
  assert.deepEqual(retired.readCursor, { receivedSeq: events.length, appliedSeq: events.length })
  const confirmed = await read()
  assert.equal(confirmed.projection.assistantMessage, "Updated the sample.")
  assert.equal(confirmed.projection.nativeTerminalOutcome, "succeeded")
  assert.deepEqual(ledger.events, events)
  assert.deepEqual(delivered, events.map(event => event.seq))
  assert.deepEqual(requests.map(request => request.split("?")[0]), [
    `POST ${studioRunsPath}`, `GET ${eventsPath}`, `GET ${eventsPath}`, `GET ${eventsPath}/stream`, `GET ${eventsPath}`,
  ])
})

test("a missing run at the current page cursor remains a definitive refusal", async () => {
  const events = journal(true)
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  const cursors: number[] = []
  const result = await restoreCodevalancheAgentStudioRunSince({
    ledger,
    pageEvents: { pageSize: 1 },
    fetchImpl: async path => {
      const afterSeq = Number(new URL(path, "http://fixture").searchParams.get("afterSeq"))
      cursors.push(afterSeq)
      if (afterSeq === 1) return Response.json({ requestId: "current-refusal", ok: false, runId, error: "run_not_found" }, { status: 404 })
      const page = buildCodevalancheAgentRunEventsPage({ runId, events, afterSeq, pageSize: 1 })
      assert.ok(page.ok)
      return Response.json({ requestId: "first-page", ok: true, runId, page: page.page })
    },
  })
  assert.equal(result.restoreState, "gone")
  assert.deepEqual(cursors, [0, 1])
  assert.deepEqual(ledger.events, events.slice(0, 1))
})

async function followQuestionAcrossRestart({ native, nativeTextSend }: { native: boolean; nativeTextSend: boolean }) {
  const conversationKey = `${workspace.id}:${workspace.conversationId}`
  const runContext = { conversationKey, workspaceId: workspace.id, conversationId: workspace.conversationId }
  const registry = createStudioActiveRunRegistry()
  const controller = new AbortController()
  assert.equal(registry.register(runContext, { kind: "native_full", controller, serverRunId: runId }), true)
  const started = journal(native).slice(0, 3)
  const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
    v: 1, runId, seq, ts: `2026-11-29T09:00:0${seq}.000Z`, kind, payloadV: 1, payload,
  })
  const question = { requestId: "fixture-question", toolCallId: "tool_edit", providerId: "external-agent" }
  const waiting = [...started, event(4, "user_question.requested", {
    ...question, expiresAt: "2026-11-29T10:00:00.000Z",
    questions: [{ id: "choice", prompt: "Use this sample?", multiSelect: false, allowOther: false, options: [{ id: "yes", label: "Yes" }] }],
  })]
  const cancelled = [...waiting,
    event(5, "run.cancel.requested", { reason: "fixture-restart" }),
    event(6, "user_question.cancelled", question),
    event(7, "tool.failed", { toolCallId: question.toolCallId, providerId: question.providerId, capabilityId: "external_agent.run", error: { code: "cancelled" } }),
    event(8, "run.cancelled", { reason: "fixture-restart" }),
  ]
  let now = 0
  const restartedAt = 6_000
  const snapshots: Array<[number, string, boolean]> = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async path => {
    assert.equal(path, `${studioRunsPath}/${runId}/events`)
    const events = now < restartedAt ? waiting : cancelled
    return Response.json({ requestId: "fixture-restart", ok: true, runId, state: replayCodevalancheAgentRun(events), events })
  }
  const result = await followAgentChatDesktopRunToTerminal({
    runId, nativeTextSend, signal: controller.signal, maxAttempts: 2,
    isCurrent: () => registry.isActive(conversationKey, controller),
    restore: () => restoreCodevalancheAgentStudioRun({ runId, fetchImpl, expectedScope: { workspaceId: workspace.id, conversationId: workspace.conversationId } }),
    sleep: async ms => { now += ms },
    onProjection: projection => {
      assert.equal(registry.isActive(conversationKey, controller), true)
      const { isRunning } = resolveAgentChatRunActivity({
        desktopProjection: projection, inFlightRequest: true,
        inFlightRunId: registry.getServerRunId(conversationKey), optimisticLocal: true,
      })
      snapshots.push([now, projection.status, isRunning])
    },
    onTerminal: () => { registry.unregister(runContext, controller) },
  })
  assert.equal(result, "terminal")
  assert.equal(registry.isActive(conversationKey), false)
  return { restartedAt, snapshots }
}

test("a restarted engine settles a native text Send waiting on a question within five seconds", async () => {
  const { restartedAt, snapshots } = await followQuestionAcrossRestart({ native: true, nativeTextSend: true })
  assert.deepEqual(snapshots, [[5_000, "waiting_user_input", true], [10_000, "cancelled", false]])
  assert.ok(snapshots[1]![0] - restartedAt <= 5_000)
})

test("the existing waiting cadence still applies outside native text Send", async () => {
  for (const options of [{ native: false, nativeTextSend: true }, { native: true, nativeTextSend: false }]) {
    const { snapshots } = await followQuestionAcrossRestart(options)
    assert.deepEqual(snapshots, [[5_000, "waiting_user_input", true], [15_000, "cancelled", false]])
  }
})
