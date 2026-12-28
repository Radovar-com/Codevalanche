import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Use the same observation, projection owner, question card and answer route as Studio.
const source = `
import React from "react"
import { createRoot } from "react-dom/client"
import { ProviderQuestionRow } from "@/app/studio/_components/CodevalancheResponseTimelineProviderQuestionRow"
import { buildCodevalancheResponseTimelineParts } from "@/app/studio/_components/codevalancheResponseTimelineModel"
import { useStudioConversationOwnedRecord } from "@/app/studio/_components/containers/studioConversationProjectionState"
import { useAgentChatRunObservation } from "@/app/studio/_components/containers/useAgentChatRunObservation"
import { createAgentChatDesktopRunControlActions } from "@/app/studio/_components/containers/agentChatDesktopRunControlActions"
import { resolveAgentChatRunActivity } from "@/app/studio/_components/containers/agentChatRunActivity"
import { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } from "@/app/studio/_components/containers/agentChatRunEventHandlers"
import { createInitialStudioState, studioReducer } from "@/app/studio/_state/studioReducer"
import { windowRunState as replayCodevalancheAgentRunState } from "@/tests/_helpers/windowRunStates"
import { buildCodevalancheAgentRunEventsPage } from "@/lib/agent/codevalancheAgentRunEventsPage"

const runId = "native-question-after-open"
const conversationKey = "ws::chat"
const workspace = { id: "ws", name: "Fixture", rootDir: "C:/fixture" }
const scope = { id: workspace.id, rootRef: "local:C:/fixture", conversationId: "chat" }
const conversation = { workspaceId: workspace.id, entries: [] }
const authority = { modelAuthorityIdentity: "fixture-owner", modelAuthorityEpoch: "open-1" }
const registry = { isActive: () => false, getServerRunId: () => null, getController: () => null }
const runContext = { conversationKey }
const fixture = window.__fixture = { engineHead: 0, calls: [], paints: [], errors: [] }
const tool = { toolCallId: "external", capabilityId: "external_agent.run", providerId: "claude" }
const question = { requestId: "appendix-question", toolCallId: tool.toolCallId, providerId: tool.providerId }
const answers = { choice: { selectedOptionIds: ["yes"] } }
const event = (seq, kind, payload) => ({
  v: 1, runId, seq, ts: "2026-11-30T10:00:00.000Z", kind, payloadV: 1, payload,
})
const pending = [
  event(1, "run.started", {
    actor: { id: "fixture-owner", kind: "local_user" }, workspace: scope,
    engine: { selectedModelId: "claude-code:haiku", source: "manual" },
    goal: null, permissionMode: "ask", permissionSnapshot: [], fullAccessAuthority: null,
    retryOfRunId: null, parentRunId: null, correlationId: "controlled-fixture",
    studioTextSend: true, runtimeContractVersion: 1, nativeRunBinding: {
      generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
      journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: "fixture-owner",
      workspaceId: workspace.id, conversationId: scope.conversationId, origin: "studio",
      admissionRequestId: "fixture-send", requestSha256: "a".repeat(64),
    },
  }),
  event(2, "tool.requested", { ...tool, input: { prompt: "Prepare the report." }, cancelPolicy: "boundary_only" }),
  event(3, "tool.started", tool),
  // Fill the first page with ordinary prior tool output. The native request is the
  // final event on that page, so its occurrence can be fenced before page 2 arrives.
  ...Array.from({ length: 124 }, (_, index) => event(index + 4, "tool.stdout", { ...tool, chunk: "Drafting report." })),
  event(128, "user_question.requested", {
    ...question, expiresAt: "2026-11-30T11:00:00.000Z",
    questions: [{ id: "choice", prompt: "Use the appendix?", multiSelect: false, allowOther: false,
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }],
  }),
  event(129, "tool.stdout", { ...tool, chunk: JSON.stringify({
    format: "codevalanche.assistant_delta.v1", itemId: "answer", text: "The appendix is optional.", done: false,
  }) }),
]
const answered = [
  ...pending,
  event(130, "user_question.answered", { ...question, answers }),
  event(131, "user_question.resume_started", question),
]
const finished = [
  ...answered,
  event(132, "tool.resolved", { ...tool, output: { exitCode: 0, worktreePath: "C:/fixture",
    diffArtifact: { artifactId: "diff", format: "unified_diff", content: "" } } }),
  event(133, "run.finished", { reason: "external_agent_conversation_completed" }),
]
const nextQuestion = [...answered, event(132, "user_question.requested", {
  ...question, requestId: "summary-question", expiresAt: "2026-11-30T11:00:00.000Z",
  questions: [{ id: "choice", prompt: "Include a summary?", multiSelect: false, allowOther: false,
    options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }],
})]
const afterAnswer = window.__followupQuestion ? nextQuestion : finished
const current = () => fixture.engineHead === pending.length ? pending : afterAnswer
fixture.engineHead = pending.length
const release = {}
const hold = (name) => new Promise(resolve => { release[name] = resolve })
fixture.release = (name) => {
  if (!release[name]) throw Error("no held response named " + name)
  release[name]()
  delete release[name]
}
const stem = "/api/codevalanche-desktop/agent/runs/" + runId
const readPage = (events, afterSeq, pageSize) => {
  const result = buildCodevalancheAgentRunEventsPage({ runId, events, afterSeq, pageSize })
  if (!result.ok) throw Error("fixture page rejected")
  const state = result.page.complete ? replayCodevalancheAgentRunState(events) : null
  return { ok: true, runId, page: result.page, ...(state ? { state } : {}) }
}
const readEvents = (events, afterSeq) => ({
  ok: true, runId, state: replayCodevalancheAgentRunState(events),
  events: events.filter(item => item.seq > afterSeq),
})
window.fetch = async (address, init = {}) => {
  const url = new URL(String(address), location.href)
  const method = init.method || "GET"
  if (url.origin !== location.origin) throw Error("forbidden external address " + url)
  if (url.pathname === stem + "/question" && method === "POST") {
    const posted = JSON.parse(init.body)
    fixture.calls.push({ name: "answer-POST", requestId: posted.requestId,
      revision: posted.expectedRequestRevision, ref: posted.expectedRequestEventRef, answers: posted.answers })
    if (posted.requestId !== question.requestId || posted.expectedRequestRevision !== 128
      || posted.answers?.choice?.selectedOptionIds?.[0] !== "yes" || fixture.engineHead !== 129) {
      return Response.json({ ok: false, error: "fixture_refused_incorrect_request" }, { status: 409 })
    }
    fixture.engineHead = afterAnswer.length
    return Response.json({ ok: true, runId, state: { runId, status: "running" } })
  }
  if (url.pathname === stem + "/events" && method === "GET") {
    const after = Number(url.searchParams.get("afterSeq") || 0)
    if (url.searchParams.has("pageVersion")) {
      const page = readPage(current(), after, Number(url.searchParams.get("pageSize") || 128))
      if (after === 128 && !fixture.calls.some(call => call.name === "open-page-2")) {
        // The engine assembled this response while seq 129 was its head. Delay only delivery,
        // keeping the exact page/state the real native route would produce at that revision.
        fixture.calls.push({ name: "open-page-2", after, head: page.page.headSeq, state: page.state?.status })
        await hold("opening")
        return Response.json(page)
      }
      if (after >= 129 && fixture.engineHead === afterAnswer.length) {
        fixture.calls.push({ name: "post-open-catchup", after, head: page.page.headSeq, state: page.state?.status })
        await hold("catchup")
        return Response.json(page)
      }
      fixture.calls.push({ name: "open-page-1", after, head: page.page.headSeq })
      return Response.json(page)
    }
    const all = current()
    const response = readEvents(all, after)
    const name = after ? "open-head-snapshot" : "answer-read"
    fixture.calls.push({ name, after, head: all.at(-1).seq, state: response.state.status })
    if (name === "answer-read" && window.__delayAnswerRead) await hold("answer")
    return Response.json(response)
  }
  if (url.pathname.includes("/harness-turn")) return Response.json({ ok: true, kept: false, running: false, runId: null })
  if (url.pathname === stem + "/events/stream" || url.pathname === "/api/codevalanche-desktop/state-notifications") {
    return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } })
  }
  fixture.calls.push({ name: "inert-unhandled-local-route", path: url.pathname, method })
  return Response.json({ ok: false, error: "fixture_unused_route" }, { status: 503 })
}

function OpenRun() {
  const projectionOwner = useStudioConversationOwnedRecord(conversationKey)
  const projection = projectionOwner.value
  const setProjection = value => projectionOwner.write(conversationKey, value)
  const [submitting, setSubmitting] = React.useState(false)
  const [studio, dispatch] = React.useReducer(studioReducer, undefined, () => createInitialStudioState({ previewSession: null }))
  const chat = React.useRef(studio.chat)
  chat.current = studio.chat
  const activeKey = React.useRef(conversationKey)
  const telemetry = React.useRef(new Map([[conversationKey, createAgentChatHarnessTelemetry()]]))
  const capture = () => authority
  const isCurrent = ticket => ticket === authority
  const stateOf = () => chat.current
  const dispatchForConversation = (_, action) => dispatch(action)
  const activity = resolveAgentChatRunActivity({ optimisticLocal: false, inFlightRequest: false, desktopProjection: projection })
  const input = {
    selectedWorkspace: workspace, conversationId: scope.conversationId, conversation, requestedNativeRunId: runId,
    setError: error => fixture.errors.push(error),
  }
  const observation = useAgentChatRunObservation({
    input, activeConversationKey: conversationKey, activeConversationKeyRef: activeKey,
    modelAuthorityIdentity: authority.modelAuthorityIdentity, modelAuthorityEpoch: authority.modelAuthorityEpoch,
    captureModelAuthorityTicket: capture, isModelAuthorityTicketCurrent: isCurrent,
    requestSettledRunRefresh: () => {}, chat: studio.chat, agentChatRunActivity: activity,
    activeStudioRunRegistry: registry, directRunServerRunIdsRef: React.useRef(new Map()),
    harnessTelemetryByConversationRef: telemetry, getConversationChatState: stateOf,
    dispatchChatActionForConversation: dispatchForConversation,
    handleCodevalancheDesktopProtocolStreamEvent: (key, entryId, event, skipApprovalWaitingLabel) =>
      applyAgentChatDesktopProtocolStreamEvent({ conversationKey: key, assistantEntryId: entryId, event,
        telemetry: telemetry.current.get(key), getConversationChatState: stateOf,
        dispatchChatActionForConversation: dispatchForConversation, skipApprovalWaitingLabel }),
    getActiveRunContext: () => runContext,
    queueClaimLedgerRef: React.useRef(new Map()), reportRunOutcome: () => {},
    desktopAgentProjection: projection, readDesktopAgentProjection: projectionOwner.read, setDesktopAgentProjection: setProjection,
    setDesktopAgentProjectionForConversation: (_, value) => setProjection(value),
    desktopAgentRunHistory: [], refreshDesktopAgentRunHistory: () => {},
  })
  const actions = createAgentChatDesktopRunControlActions({
    input, activeConversationKey: conversationKey, desktopAgentProjection: projection, activeStudioRunRegistry: registry,
    captureModelAuthorityTicket: capture, isModelAuthorityTicketCurrent: isCurrent,
    setDesktopAgentProjection: setProjection, requestSettledRunRefresh: () => {}, refreshDesktopAgentRunHistory: () => {},
    dispatch, desktopAgentRunPollReadRef: observation.desktopAgentRunPollReadRef, getConversationChatState: stateOf,
    chat: studio.chat, dispatchChatActionForConversation: dispatchForConversation,
    reportRunOutcome: () => {}, getActiveRunContext: () => runContext,
  })
  const questionPart = buildCodevalancheResponseTimelineParts({ projection, isRunningAgent: activity.isRunning,
    showLiveStatus: false, runningReviewCompare: null, runningElapsedMs: null, workspaceRevisionNotice: null,
  }).find(part => part.kind === "provider-question")
  const submitted = async (answer) => {
    setSubmitting(true)
    try { await actions.handleSubmitDesktopAgentUserQuestion(answer) }
    catch (error) { fixture.errors.push(String(error)) }
    finally { setSubmitting(false) }
  }
  const lifecycle = projection?.nativeRunStatus ?? projection?.status ?? null
  React.useLayoutEffect(() => {
    const paint = { engineHead: fixture.engineHead, lifecycle,
      card: questionPart?.question.requestId ?? null, stop: activity.isRunning }
    if (JSON.stringify(fixture.paints.at(-1)) !== JSON.stringify(paint)) fixture.paints.push(paint)
  })
  return React.createElement("section", {},
    React.createElement("output", { "data-testid": "native-lifecycle" }, lifecycle ?? ""),
    React.createElement("output", { "data-testid": "contiguous-transcript" }, studio.chat.localEntries.filter(entry => entry.role === "assistant").map(entry => entry.body).join("")),
    activity.isRunning ? React.createElement("button", {}, "Stop") : null,
    questionPart ? React.createElement(ProviderQuestionRow, { question: questionPart.question,
      isSubmitting: submitting, onSubmit: submitted }) : null)
}

createRoot(document.getElementById("root")).render(React.createElement(OpenRun))
window.__ready = true
`

for (const scenario of [
  { name: "in-order opening and answer", holdAnswer: true, followup: false },
  { name: "delayed opening does not reopen a finished run", holdAnswer: false, followup: false },
  { name: "delayed opening leaves the next question interactive", holdAnswer: false, followup: true },
]) {
  test(scenario.name, async t => {
    const browser = await chromium.launch({ headless: true, args: ["--disable-background-networking"] })
    t.after(() => browser.close())
    const context = await browser.newContext()
    const page = await context.newPage()
    const externalRoutes: string[] = []
    await page.route("**/*", route => {
      externalRoutes.push(route.request().url())
      return route.abort()
    })
    const script = await buildCodevalancheChromiumBundle({
      entry: "window.__delayAnswerRead = " + scenario.holdAnswer + ";\n"
        + "window.__followupQuestion = " + scenario.followup + ";\n" + source,
    })
    const { errors } = await openCodevalancheChromiumBundle(t, script, {
      page, language: "en", direction: "ltr", fixedTime: "2026-11-30T10:10:00.000Z",
    })
    const read = () => page.evaluate(() => {
      const fixture = (window as any).__fixture
      return { engineHead: fixture.engineHead, calls: fixture.calls, paints: fixture.paints, errors: fixture.errors }
    })
    const hasCall = (name: string) => page.waitForFunction(
      name => (window as any).__fixture.calls.some((call: { name: string }) => call.name === name),
      name, { timeout: 4_000 },
    )
    const release = (name: string) => page.evaluate(name => (window as any).__fixture.release(name), name)
    const nativeStatus = () => page.getByTestId("native-lifecycle").textContent()
    const card = page.getByText("Use the appendix?", { exact: true })
    const next = page.getByRole("radiogroup", { name: "Include a summary?", exact: true })
    const expected = scenario.followup
      ? { engineHead: 132, lifecycle: "waiting_user_input", card: "summary-question", stop: true }
      : { engineHead: 133, lifecycle: "finished", card: null, stop: false }
    await hasCall("open-page-2")
    await card.waitFor({ timeout: 3_000 })
    assert.equal(await nativeStatus(), "waiting_user_input")
    await page.getByRole("radio", { name: "Yes", exact: true }).click()
    await page.getByTestId("provider-question-continue").click()
    await hasCall("answer-read")
    const afterAnswer = await read()
    assert.equal(afterAnswer.engineHead, expected.engineHead)
    assert.equal(afterAnswer.calls.find((call: any) => call.name === "open-page-2")?.head, 129)
    assert.equal(afterAnswer.calls.find((call: any) => call.name === "answer-POST")?.revision, 128)
    assert.match(afterAnswer.calls.find((call: any) => call.name === "answer-POST")?.ref, /^native-request:native-question-after-open:128$/)
    assert.equal(afterAnswer.calls.find((call: any) => call.name === "answer-read")?.state, expected.lifecycle)
    if (!scenario.holdAnswer) {
      await card.waitFor({ state: "detached", timeout: 3_000 })
      assert.deepEqual((await read()).paints.at(-1), expected)
    }
    await release("opening")
    await page.getByTestId("contiguous-transcript").getByText("The appendix is optional.", { exact: true }).waitFor({ timeout: 3_000 })
    if (scenario.holdAnswer) {
      await release("answer")
      await card.waitFor({ state: "detached", timeout: 3_000 })
    }
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const final = await read()
    t.diagnostic(JSON.stringify({ calls: final.calls, paints: final.paints, cardCount: await card.count(),
      stopCount: await page.getByRole("button", { name: "Stop", exact: true }).count() }))
    assert.deepEqual(final.errors, [])
    assert.deepEqual(errors, [])
    assert.deepEqual(externalRoutes, [])
    const accepted = final.paints.findIndex(
      (paint: any) => paint.engineHead === expected.engineHead && paint.lifecycle === expected.lifecycle && paint.card === expected.card,
    )
    assert.ok(accepted >= 0, "the answer's state reached the screen before any held reconciliation")
    assert.deepEqual(final.paints.slice(accepted), [expected],
      "an earlier opening page cannot replace the answer's state")
    assert.equal(await nativeStatus(), expected.lifecycle)
    assert.equal(await card.count(), 0)
    assert.equal(await next.count(), scenario.followup ? 1 : 0)
    if (scenario.followup) {
      await next.getByRole("radio", { name: "No", exact: true }).click()
      assert.equal(await next.getByRole("radio", { name: "No", exact: true }).getAttribute("aria-checked"), "true")
    }
  })
}
