import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// N15. An agent's run was cut off by a sudden close. After the restart the
// engine starts a new run in the same thread, and the new run asks a question.
// The window still remembers the old run. The thread must show the new
// question, not only the old "Run interrupted" card.
// Real parts used: the run observation, the run history rows, the timeline
// parts, the question row and the interrupted row. Only fetch is simulated.
const source = `
import React from "react"
import { createRoot } from "react-dom/client"
import { ProviderQuestionRow } from "@/app/studio/_components/CodevalancheResponseTimelineProviderQuestionRow"
import { InterruptedRecoveryRow } from "@/app/studio/_components/CodevalancheResponseTimelineRecoveryRows"
import { buildCodevalancheResponseTimelineParts } from "@/app/studio/_components/codevalancheResponseTimelineModel"
import { useStudioConversationOwnedRecord } from "@/app/studio/_components/containers/studioConversationProjectionState"
import { useAgentChatRunObservation } from "@/app/studio/_components/containers/useAgentChatRunObservation"
import { writeStoredDesktopAgentRunId } from "@/app/studio/_components/containers/codevalancheDesktopAgentRunStorage"
import { resolveAgentChatRunActivity } from "@/app/studio/_components/containers/agentChatRunActivity"
import { createAgentChatHarnessTelemetry } from "@/app/studio/_components/containers/agentChatRunEventHandlers"
import { createInitialStudioState, studioReducer } from "@/app/studio/_state/studioReducer"
import { windowRunState as replayCodevalancheAgentRunState } from "@/tests/_helpers/windowRunStates"
import { buildCodevalancheAgentRunEventsPage } from "@/lib/agent/codevalancheAgentRunEventsPage"
import { buildCodevalancheAgentStudioRunHistoryRow } from "@/lib/agent/codevalancheAgentStudioRunHistory"

const conversationKey = "ws::chat"
const workspace = { id: "ws", name: "Fixture", rootDir: "C:/fixture" }
const conversation = { workspaceId: workspace.id, entries: [] }
const authority = { modelAuthorityIdentity: "fixture-owner", modelAuthorityEpoch: "open-1" }
const registry = { isActive: () => false, getServerRunId: () => null, getController: () => null }
const runContext = { conversationKey }
const fixture = window.__fixture = { reads: [], errors: [] }

const buildRun = (runId, minute, parts) => parts.map(([kind, payload], index) => ({
  v: 1, runId, seq: index + 1, ts: "2026-11-30T10:0" + minute + ":0" + index + ".000Z", kind, payloadV: 1, payload,
}))
const opened = (runId) => {
  const tool = { toolCallId: "external_" + runId, capabilityId: "external_agent.run", providerId: "external-agent" }
  return { tool, parts: [
    ["run.started", {
      actor: { id: "fixture-owner", kind: "local_user" },
      workspace: { id: workspace.id, rootRef: "local:C:/fixture", conversationId: "chat" },
      engine: { selectedModelId: "claude:sonnet", source: "manual" },
      goal: null, permissionMode: "ask", permissionSnapshot: [], fullAccessAuthority: null,
      retryOfRunId: null, parentRunId: null, correlationId: "fixture", runtimeContractVersion: 1,
    }],
    ["tool.requested", { ...tool, input: { prompt: "Ask before you publish." }, cancelPolicy: "boundary_only" }],
    ["tool.started", tool],
  ] }
}
const ask = (tool, requestId, prompt) => ["user_question.requested", {
  requestId, toolCallId: tool.toolCallId, providerId: tool.providerId, expiresAt: "2027-11-30T11:00:00.000Z",
  questions: [{ id: "choice", prompt, multiSelect: false, allowOther: false,
    options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }],
}]
const old = opened("run_missions_old")
const next = opened("run_missions_new")
const runs = {
  run_missions_old: buildRun("run_missions_old", 0, [
    ...old.parts,
    // The order the engine records: asked, answered, then the app closed before
    // the agent went on. The control leaves the question and answer out.
    ...(window.__oldRunAsked ? [
      ask(old.tool, "old-question", "Publish the first draft?"),
      ["user_question.answered", { requestId: "old-question", toolCallId: old.tool.toolCallId, providerId: old.tool.providerId,
        answers: { choice: { selectedOptionIds: ["yes"], freeText: "" } } }],
    ] : []),
    ["tool.failed", { ...old.tool, error: {
      code: "external_agent_interrupted_by_runtime_restart", message: "The app restarted while the agent was working." } }],
  ]),
  run_missions_new: buildRun("run_missions_new", 5, [...next.parts, ask(next.tool, "new-question", "Publish the final draft?")]),
}
const states = Object.fromEntries(Object.entries(runs).map(([id, events]) => [id, replayCodevalancheAgentRunState(events)]))
const history = Object.entries(runs).map(([id, events]) => buildCodevalancheAgentStudioRunHistoryRow(events, states[id]).item)
fixture.history = history.map(row => [row.runId, row.status])

window.fetch = async (address, init = {}) => {
  const url = new URL(String(address), location.href)
  const match = /\\/agent\\/runs\\/([^/]+)\\/events$/.exec(url.pathname)
  if (match) {
    const runId = match[1], events = runs[runId], after = Number(url.searchParams.get("afterSeq") || 0)
    fixture.reads.push(runId)
    if (url.searchParams.has("pageVersion")) {
      const result = buildCodevalancheAgentRunEventsPage({ runId, events, afterSeq: after, pageSize: 128 })
      return Response.json({ ok: true, runId, page: result.page, ...(result.page.complete ? { state: states[runId] } : {}) })
    }
    return Response.json({ ok: true, runId, state: states[runId], events: events.filter(item => item.seq > after) })
  }
  if (url.pathname.endsWith("/events/stream") || url.pathname.endsWith("/state-notifications")) {
    return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } })
  }
  if (url.pathname.includes("/harness-turn")) return Response.json({ ok: true, kept: false, running: false, runId: null })
  return Response.json({ ok: false, error: "fixture_unused_route" }, { status: 503 })
}

function Thread() {
  const owner = useStudioConversationOwnedRecord(conversationKey)
  const projection = owner.value
  const setProjection = value => owner.write(conversationKey, value)
  const [studio, dispatch] = React.useReducer(studioReducer, undefined, () => createInitialStudioState({ previewSession: null }))
  const chat = React.useRef(studio.chat)
  chat.current = studio.chat
  const [runHistory, setRunHistory] = React.useState([])
  const activity = resolveAgentChatRunActivity({ optimisticLocal: false, inFlightRequest: false, desktopProjection: projection })
  useAgentChatRunObservation({
    input: { selectedWorkspace: workspace, conversationId: "chat", conversation, requestedNativeRunId: null,
      observeCoordinatorWorkerRun: true, setError: error => fixture.errors.push(String(error)) },
    activeConversationKey: conversationKey, activeConversationKeyRef: React.useRef(conversationKey),
    modelAuthorityIdentity: authority.modelAuthorityIdentity, modelAuthorityEpoch: authority.modelAuthorityEpoch,
    captureModelAuthorityTicket: () => authority, isModelAuthorityTicketCurrent: ticket => ticket === authority,
    requestSettledRunRefresh: () => {}, chat: studio.chat, agentChatRunActivity: activity,
    activeStudioRunRegistry: registry, directRunServerRunIdsRef: React.useRef(new Map()),
    harnessTelemetryByConversationRef: React.useRef(new Map([[conversationKey, createAgentChatHarnessTelemetry()]])),
    getConversationChatState: () => chat.current, dispatchChatActionForConversation: (_, action) => dispatch(action),
    handleCodevalancheDesktopProtocolStreamEvent: () => {}, getActiveRunContext: () => runContext,
    queueClaimLedgerRef: React.useRef(new Map()), reportRunOutcome: () => {},
    desktopAgentProjection: projection, readDesktopAgentProjection: owner.read, setDesktopAgentProjection: setProjection,
    setDesktopAgentProjectionForConversation: (_, value) => setProjection(value),
    desktopAgentRunHistory: runHistory, refreshDesktopAgentRunHistory: () => setRunHistory(history),
  })
  const parts = buildCodevalancheResponseTimelineParts({ projection, isRunningAgent: activity.isRunning,
    showLiveStatus: false, runningReviewCompare: null, runningElapsedMs: null, workspaceRevisionNotice: null })
  return React.createElement("section", { "data-run": projection?.runId ?? "" }, parts.map(part =>
    part.kind === "recovery" ? React.createElement(InterruptedRecoveryRow, { key: part.id, part, pendingAction: null, onAction: () => {} })
      : part.kind === "provider-question" ? React.createElement(ProviderQuestionRow, { key: part.id, question: part.question, isSubmitting: false, onSubmit: () => {} })
        : null))
}

// What the window kept from before the close.
writeStoredDesktopAgentRunId(workspace.id, "chat", "C:/fixture", "run_missions_old", authority.modelAuthorityIdentity)
createRoot(document.getElementById("root")).render(React.createElement(Thread))
window.__ready = true
`

for (const { name, asked } of [
  { name: "N15 control: a cut run that never asked gives way to the new run's question", asked: false },
  { name: "N15: a cut run whose question was already answered gives way to the new run's question", asked: true },
]) {
  test(name, async t => {
    const browser = await chromium.launch({ headless: true, args: ["--disable-background-networking"] })
    t.after(() => browser.close())
    const page = await browser.newPage()
    const script = await buildCodevalancheChromiumBundle({ entry: `window.__oldRunAsked = ${asked};\n${source}` })
    const { errors } = await openCodevalancheChromiumBundle(t, script, {
      page, language: "en", direction: "ltr", fixedTime: "2026-11-30T10:10:00.000Z",
    })
    await page.waitForFunction(() => (window as any).__fixture.reads.includes("run_missions_old"), null, { timeout: 5_000 })
    const question = page.getByText("Publish the final draft?", { exact: true }).first()
    await question.waitFor({ timeout: 4_000 }).catch(() => {})
    const seen = await page.evaluate(() => ({ ...(window as any).__fixture, screen: document.body.innerText }))
    t.diagnostic(JSON.stringify(seen))
    assert.deepEqual(errors, [])
    assert.deepEqual(seen.errors, [])
    assert.deepEqual(seen.history, [["run_missions_old", "interrupted"], ["run_missions_new", "waiting_user_input"]],
      "the engine's list names the cut run and the new run that waits for an answer")
    assert.equal(await question.isVisible(), true,
      "the thread does not show the new run's question; it shows: " + seen.screen.replace(/\s+/g, " "))
    assert.equal(seen.screen.includes("Run interrupted"), false, "the old card is still over the new question")
  })
}
