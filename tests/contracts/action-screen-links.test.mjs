import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import * as generated from "../../lib/generated/contracts/agent-actions/index.ts"
import { isDecisionTimeout, limitApprovalReason } from "../../lib/agent/codevalancheAgentApprovalInput.ts"

// No DOM or network. Exercise the Studio handlers and their presentation ports
// with the production serializer, response reader and split Stop transport.
const source = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
const studio = name => source("app/studio/_components/" + name)
const controls = name => studio("containers/" + name + ".ts")
const protocol = source("lib/agent/codevalancheAgentProtocolClient.ts")
const segment = (text, start, end) => {
  const a = text.indexOf(start), b = end ? text.indexOf(end, a) : text.length
  assert.ok(a >= 0 && b > a, start)
  return text.slice(a, b)
}
const sidebar = studio("CodevalancheStudioSidebarDecisions.tsx")
const coordinator = studio("CodevalancheStudioCoordinatorAttention.tsx")
const done = segment(coordinator, "const done = acknowledgement", "// Answered here")
const doneLabel = segment(coordinator, "const doneLabel =", "return <div")
const status = segment(coordinator, "{unconfirmed ? t(", "}</p>").slice(1)
const renderStatus = Function("problem", "acknowledgement", "request", "t",
  "const unavailable = false, unsupported = false, sentLabel = 'sent'\n" + done + doneLabel + "return " + status)
const editor = studio("CodevalancheStudioComposerEditorRowView.tsx")
const parts = [
  "function composer(stop, agentPrompt, redirect) { const running = true, pointerStop = {}, chatInputRef = {}," +
    " handlersRef = { current: { stopOrRedirect: redirect } }, onPointerDown = null, onPointerCancel = null, onClick = null\n" +
    segment(editor, "const rememberPress = (event: PointerEvent", "return <Button") + "return { rememberPress, cancelPress, press } }",
  segment(controls("agentChatApprovalActionFeedback"), "export function withAgentChatApprovalActionFeedback("),
  segment(studio("codevalancheHostLoadForceStop.ts"), "export const forceStopCodevalancheHostLoadRun:", "/**"),
  segment(studio("codevalancheStudioDecisionSends.ts"), "const CODEVALANCHE_STUDIO_DECISION_SEND_DELAY_MS", "const shared ="),
  segment(protocol, "export const CODEVALANCHE_AGENT_COMMAND_ID_HEADER", "function buildCodevalancheAgentProtocolStartBody"),
  segment(protocol, "function sendDecision(", "/** H112:"),
  segment(protocol, "export async function answerCodevalancheAgentUserQuestion(", "const fetchRunEventsWithinDeadline"),
  segment(source("lib/agent/codevalancheAgentStudioPendingApproval.ts"), "export function listCodevalancheAgentStudioPendingApprovals(", "/** The card of one"),
  segment(controls("agentChatRunRefusalMessage"), "function runEnded("),
  segment(controls("agentChatHumanAnswerSend"), "const PROTOCOL_CLIENT:"),
  segment(controls("agentChatDesktopRunControlActions"), "export function createAgentChatDesktopRunControlActions("),
  segment(controls("agentChatStopRunActions"), "export function createAgentChatStopRunActions("),
  segment(sidebar, "function decisionProjection(", "/** The owner"),
  "async function sidebarApproval(card, choice, reason) {" +
    segment(sidebar, "const sent = fromSend(await sendCodevalancheAgentApprovalAnswer", "const outcome = sent.ok") + "return sent }",
  "function sidebarQuestion(card, answers) { return (" +
    segment(sidebar, "async () => fromSend(await sendCodevalancheAgentQuestionAnswer", ")\n    }}") + ")() }",
  segment(coordinator, "async function answer(decision:", "  const buttonClass"),
]
const code = stripTypeScriptTypes(parts.join("\n")).replace(/^export /gmu, "")
const noop = () => {}
const identity = x => x
const runId = "run1"
const occurrence = { expectedRequestEventRef: "event1", expectedRequestRevision: 7 }
const approval = { approvalId: "a1", scope: "fs.write", denyReason: true, ...occurrence }
const question = { requestId: "q1", ...occurrence }
const answers = { q: { selectedOptionIds: ["choice"] } }
const live = { ok: true, runId, state: { runId, status: "running" } }
const resumed = { ok: true, runId, resumed: true, delivered: false, nextRunId: "run2" }

function fixture(reply, options = {}) {
  const calls = [], errors = [], published = [], transitions = [], labels = [], queues = []
  const projection = { runId, status: "running", pendingApproval: approval, pendingUserQuestion: question }
  const scope = { workspaceId: "ws", conversationId: "c", conversationKey: "key" }
  const reads = [], toasts = [], journal = []
  let owner = runId, pending, problem, acknowledgement
  const post = async (path, init) => {
    calls.push({ path, method: init.method, body: JSON.parse(init.body), headers: init.headers })
    if (options.other) owner = "replacement"
    if (options.lost || (options.timeout && calls.length === 1)) throw Object.assign(new Error("fixture"), { name: "TimeoutError" })
    return { ok: options.httpOk !== false, status: options.httpStatus, json: async () => structuredClone(reply) }
  }
  const ports = {
    ...generated, limitApprovalReason, isDecisionTimeout, isCodevalancheStopTimeout: generated.isAgentActionTimeout,
    readCodevalancheAgentStopResult: async id => { reads.push(id); return options.read },
    showStudioFeedbackToast: toast => toasts.push(toast), studioT: identity,
    codevalancheRouteFetch: post, requestCodevalancheRoute: post, fetch: post,
    createCodevalancheAgentProtocolRequestId: prefix => prefix + "_test", createRequestId: () => "stop1",
    codevalancheHeldAsks: { urgent: run => run(), beginUrgent: () => noop },
    AbortSignal: { timeout: () => new AbortController().signal },
    createCodevalancheStudioMessage: identity, translateCodevalancheStudioDisplayMessage: identity,
    translateCodevalancheStudioMessage: identity, readCodevalancheStudioFailureReason: () => null,
    formatCodevalancheStudioFailure: identity, startTransition: run => run(),
    readStudioEngineRunningWork: () => ({ items: [] }), noteAgentChatPersonStop: noop, dispatchCodevalancheStudioWorkspaceFilesChanged: noop,
    pauseAgentChatConversationQueue: async () => queues.push("pause"),
    isCodevalancheDesktopAgentRunLiveStatus: status => status === "running",
    readAgentChatRunAfterAnswer: async input => input.readWholeRun(),
    resolveCodevalancheDesktopStudioWorkspaceRoot: () => null, isOlderAgentChatHandoffProjection: () => false,
    restoreCodevalancheAgentStudioRun: async input => {
      reads.push([input.runId, input.observeOnly, input.expectedScope])
      return { ok: !options.failedRead, projection: { runId: input.runId } }
    },
    busy: false, sessionScope: "fixture", notificationSessionScope: () => "fixture", occurrenceMatches: true,
    wrapper: { current: null }, store: null, document: { activeElement: null }, setBusy: noop,
    item: { requestEventRef: occurrence.expectedRequestEventRef, requestRevision: occurrence.expectedRequestRevision },
    request: options.coordinatorQuestion ? { ...question, runId, kind: "question" } : { ...approval, runId, kind: "approval" },
    inlineApproval: true, choices: [1, 2], setProblem: label => { problem = label; if (label) labels.push(label) },
    setAcknowledgement: label => { acknowledgement = label; if (label) labels.push(label) },
  }
  const api = Function(...Object.keys(ports), code + "\nreturn { createAgentChatDesktopRunControlActions, " +
    "createAgentChatStopRunActions, createAgentChatAdmissionCancelLatch, sidebarApproval, sidebarQuestion, answer, " +
    "withAgentChatApprovalActionFeedback, forceStopCodevalancheHostLoadRun, composer, createCodevalancheStudioDecisionSends }")(...Object.values(ports))
  const controller = {}
  const state = {
    activeConversationKey: scope.conversationKey, desktopAgentProjection: projection,
    runningWorkReceipt: { runId, epoch: "view1", seq: 4 }, readDesktopAgentProjection: () => projection,
    getActiveRunContext: () => scope, captureGoalScope: () => scope, isGoalScopeCurrent: () => true,
    input: { setError: value => errors.push(value), selectedWorkspace: { id: scope.workspaceId }, conversationId: scope.conversationId },
    desktopAgentRunPollReadRef: { current: null }, captureModelAuthorityTicket: () => ({}), isModelAuthorityTicketCurrent: () => true,
    activeStudioRunRegistry: { isActive: () => true, getController: () => controller,
      getServerRunId: () => owner, abort: (key, reason) => transitions.push([key, reason]) },
    setDesktopAgentProjection: value => published.push(value), refreshDesktopAgentRunHistory: noop,
    requestSettledRunRefresh: noop, handoff: { beginRequest: () => 1, admit: (_, id) => (pending = id),
      read: () => pending, clear: () => { pending = null } },
    refreshQueue: async () => queues.push("refresh"), now: () => 0,
    watchDurableStop: options.journal ? (key, id) => {
      journal.push([key, id])
      return { confirmed: Promise.resolve(), release: () => journal.push("released") }
    } : undefined,
    beginStopFeedback: () => () => transitions.push("feedback-ended"),
    dispatchChatActionForConversation: (key, action) => transitions.push([key, action]),
    router: { refresh: () => transitions.push("refresh") },
    admissionCancelLatchRef: { current: api.createAgentChatAdmissionCancelLatch() },
  }
  const actions = api.withAgentChatApprovalActionFeedback(api.createAgentChatDesktopRunControlActions(state), state.input.setError, { ...state, runId })
  const click = api.composer(api.createAgentChatStopRunActions(state).handleStopAgentRun, options.prompt ?? "", () => transitions.push("redirect"))
  const stop = () => {
    click.rememberPress({ isPrimary: true, button: 0 })
    return click.press({ detail: 1 })
  }
  const send = op => op === "approve" ? api.sidebarApproval({ projection, approval }, "once") : api.sidebarQuestion({ projection, question }, answers)
  const store = api.createCodevalancheStudioDecisionSends({ set: noop, clear: noop })
  const rendered = (current = null) => renderStatus(problem, acknowledgement, current, identity)
  return { calls, errors, published, transitions, labels, queues, actions, stop, send, store, rendered,
    reads, toasts, journal, click, hostStop: api.forceStopCodevalancheHostLoadRun, coordinator: api.answer }
}

function sent(state, action) {
  assert.equal(state.calls.length, 1)
  const [{ path, method, body }] = state.calls
  assert.equal(method, "POST")
  assert.equal(path, "/api/codevalanche-desktop/agent/runs/run1/" + action)
  assert.equal(body.expectedRequestEventRef, occurrence.expectedRequestEventRef)
  assert.equal(body.expectedRequestRevision, occurrence.expectedRequestRevision)
  return body
}

test("Studio approval controls send the displayed occurrence and publish only a validated successor", async () => {
  for (const grant of ["auto", "batch", "deny"]) {
    const s = fixture(resumed)
    if (grant === "deny") await s.actions.handleDenyDesktopAgentApproval("a1", "fs.write", "declined")
    else await s.actions.handleApproveDesktopAgentApproval("a1", "fs.write", { batched: grant === "batch" })
    const body = sent(s, "approve")
    assert.equal(body.grant, grant)
    assert.equal(body.approvalId, "a1")
    if (grant === "deny") assert.equal(body.reason, "declined")
    assert.deepEqual(s.published, [{ runId: "run2" }])
    assert.deepEqual(s.errors, [])
  }
  const stale = fixture(resumed, { other: true })
  await stale.actions.handleApproveDesktopAgentApproval("a1", "fs.write")
  assert.deepEqual(stale.published, [])
})

test("Studio question controls retain the choice and show a form refusal under its field", async () => {
  const s = fixture(resumed)
  await s.actions.handleSubmitDesktopAgentUserQuestion(answers)
  const body = sent(s, "question")
  assert.equal(body.requestId, "q1")
  assert.deepEqual(body.answers, answers)
  assert.deepEqual(s.published, [{ runId: "run2" }])
  const details = { field: "choice", rule: "required" }
  const form = fixture({ ok: false, runId, error: "elicitation_content_invalid", details }, { httpOk: false })
  const elicitation = { action: "accept", content: {} }
  assert.deepEqual(await form.actions.handleAnswerDesktopAgentElicitation(elicitation), { problem: details })
  assert.deepEqual(sent(form, "question").elicitation, elicitation)
  assert.deepEqual(form.errors, [])
})

test("Studio sidebar classifies an expired card, a timeout and a contradictory answer separately", async () => {
  const closed = fixture({ ok: false, code: "native_approval_expired", error: "expired" })
  const expired = await closed.send("approve")
  assert.deepEqual(expired, { ok: false, notNeeded: true, message: "studio.runRefusal.answerNotNeeded" })
  const lost = fixture(null, { timeout: true })
  const pending = await lost.send("question")
  assert.equal(pending.unconfirmedRunId, runId)
  assert.equal(pending.message, "studio.composer.steer.unconfirmed")
  assert.equal(lost.calls.length, 1)
  const bad = fixture({ ...resumed, nextRunId: runId })
  assert.deepEqual(await bad.send("question"), { ok: false, notNeeded: false, message: "studio.runRefusal.questionFailed" })
})

test("Studio coordinator receipts distinguish sent, continued, unconfirmed and invalid answers", async () => {
  for (const [body, options, expected] of [
    [live, {}, "sent"], [resumed, { coordinatorQuestion: true }, "continued"],
    [live, { timeout: true }, "unconfirmed"], [{ ...live, runId: "other" }, {}, "failed"],
    [resumed, { httpOk: false, coordinatorQuestion: true }, "failed"],
  ]) {
    const s = fixture(body, options)
    await s.coordinator(options.coordinatorQuestion ? { questionId: "q", optionId: "choice" } : "allow")
    sent(s, options.coordinatorQuestion ? "question" : "approve")
    assert.deepEqual(s.labels, [expected])
    const messages = { sent: "sent", continued: "studio.runFlow.continuedAfterAnswer",
      failed: "studio.coordinator.unavailable", unconfirmed: "studio.composer.steer.unconfirmed" }
    assert.equal(s.rendered(), messages[expected])
    if (expected === "sent" || expected === "continued") assert.equal(s.rendered({ runId }), null)
  }
})

test("visible Stop retries the original press, clears only confirmed cards and refreshes the paused queue", async () => {
  const s = fixture({ ok: true, runId, state: { runId, status: "cancelled" },
    queuePause: { attempted: true, paused: true, error: null } }, { timeout: true })
  await s.stop()
  assert.equal(s.calls.length, 2)
  assert.deepEqual(s.calls[0], s.calls[1])
  const [call] = s.calls
  assert.equal(call.method, "POST")
  assert.equal(call.path, "/api/codevalanche-desktop/agent/runs/run1/cancel")
  assert.equal(call.headers["x-codevalanche-command-id"], "stop1")
  assert.deepEqual(call.body, { id: "stop1", pressedAt: "1970-01-01T00:00:00.000Z",
    viewEpoch: "view1", viewSeq: 4, reason: "user", autoCancelIfSafe: true })
  assert.deepEqual(s.queues, ["refresh"])
  assert.deepEqual(s.transitions, [["key", "user_cancelled"], ["key", { type: "chat/setRunning", isRunning: false }], "refresh"])
  assert.equal(s.published[0].pendingApproval, null)
  assert.equal(s.published[0].pendingUserQuestion, null)
  assert.deepEqual(s.errors, [])
})

test("visible Stop keeps the stream on a pending, malformed, refused or stale answer", async () => {
  for (const [body, options, notices, transitions] of [
    [{ ok: true, runId, state: { status: "cancel_requested" } }, {}, [], []],
    [{ ok: true, runId, answerKept: true }, {}, [], []],
    [{ ok: false, runId, error: "run_terminal:run1:run.finished" }, {}, [], ["feedback-ended", "refresh"]],
    [{ ok: true, runId, state: { status: "cancelled" } }, { other: true }, [], []],
    [null, {}, ["studio.runRefusal.stopUnconfirmed"], ["feedback-ended"]],
    [{ ok: true, runId, state: { runId: "other", status: "cancelled" } }, {}, ["studio.runRefusal.stopUnconfirmed"], ["feedback-ended"]],
    [{ ok: true, runId, state: { status: "cancelled" } }, { httpOk: false }, ["studio.runRefusal.stopUnconfirmed"], ["feedback-ended"]],
  ]) {
    const s = fixture(body, options)
    await s.stop()
    assert.equal(s.calls.length, 1)
    assert.deepEqual(s.errors, notices)
    assert.deepEqual(s.transitions, transitions)
    assert.deepEqual(s.published, [])
    assert.deepEqual(s.queues, [])
  }
})


test("Studio sidebar preserves unconfirmed and failed lines, retires expired cards and allows undo before send", async () => {
  for (const [action, body, options, phase, message] of [
    ["approve", live, {}, "sent", null],
    ["approve", { ok: false, code: "native_approval_expired", error: "expired" }, {}, undefined, undefined],
    ["approve", null, { timeout: true }, "unconfirmed", "studio.composer.steer.unconfirmed"],
    ["question", null, { timeout: true }, "unconfirmed", "studio.composer.steer.unconfirmed"],
    ["question", { ...resumed, nextRunId: runId }, {}, "failed", "studio.runRefusal.questionFailed"],
    ["approve", { ...live, runId: "other" }, {}, "failed", "studio.runRefusal.approveFailed"],
  ]) {
    const s = fixture(body, options)
    const schedule = () => s.store.schedule({ key: "card", title: "title", result: "choice", conversationId: "c" }, () => s.send(action))
    schedule()
    assert.equal(s.store.read()[0].phase, "waiting")
    assert.equal(s.store.undo("card"), true)
    assert.equal(s.calls.length, 0)
    schedule()
    await s.store.flush()
    sent(s, action)
    assert.equal(s.store.read()[0]?.phase, phase)
    assert.equal(s.store.read()[0]?.error, message)
  }
  for (const phase of ["unconfirmed", "failed"]) {
    const line = segment(sidebar, 'if (send.phase === "' + phase + '")', "</EventLine>")
    assert.ok(line.includes('data-testid="decision-' + phase + '"') && line.includes("{send.error}"))
  }
})

test("visible Stop uses the addressed read after two timeouts or shows the retry message", async () => {
  for (const status of ["cancelled", "cancel_requested", undefined]) {
    const s = fixture(null, { lost: true, read: status ? { state: { runId, status } } : undefined })
    await s.stop()
    assert.equal(s.calls.length, 2)
    assert.deepEqual(s.calls[0], s.calls[1])
    assert.deepEqual(s.reads, [runId])
    assert.equal(s.published.length, status === "cancelled" ? 1 : 0)
    assert.deepEqual(s.errors, [])
    assert.deepEqual(s.toasts.map(t => [t.kind, t.message, t.action.label]),
      status ? [] : [["error", "studio.core.agentBackgroundWorkStoppedUnconfirmed", "studio.core.tryAgain"]])
  }
})

test("a confirmed journal Stop is presented once despite a late refusal and a separate queue error stays visible", async () => {
  const s = fixture({ ok: false, runId, error: "refused" }, { journal: true })
  await s.stop()
  assert.deepEqual(s.journal, [["key", runId], "released"])
  assert.deepEqual(s.transitions, [["key", "user_cancelled"], ["key", { type: "chat/setRunning", isRunning: false }], "refresh"])
  assert.equal(s.published.length, 1)
  assert.deepEqual(s.errors, [])
  const pause = fixture({ ok: true, runId, state: { runId, status: "cancelled" },
    queuePause: { attempted: true, paused: false, error: "unavailable" } })
  await pause.stop()
  assert.equal(pause.published.length, 1)
  assert.deepEqual(pause.errors, ["studio.runRefusal.queuePauseFailed"])
  assert.deepEqual(pause.queues, [])
})

test("Studio answers with a missed deadline request an observe-only read and keep the cards on read failure", async () => {
  for (const action of ["approve", "question"]) {
    const s = fixture(null, { timeout: true, failedRead: true })
    if (action === "approve") await s.actions.handleApproveDesktopAgentApproval("a1", "fs.write")
    else await s.actions.handleSubmitDesktopAgentUserQuestion(answers)
    sent(s, action)
    assert.deepEqual(s.reads, [[runId, true, { workspaceId: "ws", conversationId: "c" }]])
    assert.deepEqual(s.published, [])
    assert.deepEqual(s.errors, ["studio.composer.steer.unconfirmed"])
  }
})

test("Studio composer drops a cancelled press and redirects typed text without sending Stop", async () => {
  const cancelled = fixture(null)
  cancelled.click.rememberPress({ isPrimary: true, button: 0 })
  cancelled.click.cancelPress({ isPrimary: true })
  await cancelled.click.press({ detail: 1 })
  assert.equal(cancelled.calls.length, 0)
  const redirect = fixture(null, { prompt: "new text" })
  await redirect.stop()
  assert.equal(redirect.calls.length, 0)
  assert.deepEqual(redirect.transitions, ["redirect"])
})

test("Studio host load Stop distinguishes terminal, pending, refused and unconfirmed receipts", async () => {
  for (const [body, options, expected] of [
    [{ ok: true, runId, state: { runId, status: "cancelled" } }, {}, "stopped"],
    [{ ok: true, runId, state: { runId, status: "cancel_requested" } }, {}, "stopping"],
    [{ ok: false, error: "run_terminal:run1:run.finished" }, {}, "ended"],
    [{ ok: false, error: "run_terminal:other:run.finished" }, {}, "failed"],
    [null, { lost: true }, "unconfirmed"],
  ]) {
    const s = fixture(body, options)
    assert.equal(await s.hostStop(runId), expected)
    assert.equal(s.calls[0].path, "/api/codevalanche-desktop/agent/runs/run1/cancel")
    assert.equal(s.calls.length, options.lost ? 2 : 1)
  }
})

// The handlers above run without a renderer. Guard the real import edges and
// JSX bindings too, so a detached implementation cannot pass by itself.
test("Studio binds these handlers to the generated protocol and to the actual answer and Stop controls", () => {
  function imports(text, path, names) {
    const matches = text.matchAll(/^import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/gm)
    const bindings = [...matches].filter(([, , file]) => file.replace(/\.ts$/, "").endsWith("/" + path))
      .flatMap(([, names]) => names.split(",").map(name => name.trim()))
    for (const name of names) assert.ok(bindings.includes(name), path + " -> " + name)
  }
  const decision = ["approveCodevalancheAgentRun", "rejectCodevalancheAgentRunApproval", "answerCodevalancheAgentUserQuestion"]
  const send = ["sendCodevalancheAgentApprovalAnswer", "sendCodevalancheAgentElicitationAnswer", "sendCodevalancheAgentQuestionAnswer"]
  imports(protocol, "generated/contracts/agent-actions/index", ["approveRun", "answerQuestion", "cancelRun"])
  imports(controls("agentChatHumanAnswerSend"), "codevalancheAgentProtocolClient", [...decision, "answerCodevalancheAgentElicitation"])
  imports(coordinator, "codevalancheAgentProtocolClient", decision)
  imports(controls("agentChatDesktopRunControlActions"), "agentChatHumanAnswerSend", send)
  imports(sidebar, "agentChatHumanAnswerSend", send)
  imports(controls("agentChatStopRunActions"), "codevalancheAgentProtocolClient",
    ["prepareCodevalancheAgentRunCancel", "requestCodevalancheAgentRunCancel", "isAgentRunCancelReceiptConsistent"])
  imports(editor, "agentChatStopRunActions", ["AgentChatComposerStopContext"])
  const view = studio("containers/AgentChatContainer.tsx")
  for (const action of ["ApproveDesktopAgentApproval", "DenyDesktopAgentApproval", "SubmitDesktopAgentUserQuestion", "AnswerDesktopAgentElicitation"]) {
    assert.ok(view.includes("on" + action + "={desktopRunControlActions.handle" + action + "}"))
  }
  assert.match(controls("useAgentChatRunStream"), /withAgentChatApprovalActionFeedback\(createAgentChatDesktopRunControlActions\(/)
  assert.match(view, /<AgentChatStopPresentation stop=\{handleStopAgentRun\}/)
  assert.match(editor, /onPointerDown=\{rememberPress\} onPointerCancel=\{cancelPress\} onClick=\{press\}/)
  assert.match(coordinator, /void answer\("allow"\)/)
  assert.match(coordinator, /void answer\("deny"\)/)
  assert.match(coordinator, /void answer\(\{ questionId: question!\.id, optionId: option\.id \}\)/)
})

for (const action of ["approve", "question"]) {
  for (const [invalid, body] of [
    ["successor outside the allowed run id domain", { ...resumed, nextRunId: ".." }],
    ["a control character in the successor", { ...resumed, nextRunId: "run\r2" }],
    ["an oversized successor", { ...resumed, nextRunId: "𐐀".repeat(513) }],
    ["an empty terminal reason", { ok: false, error: "run_terminal:run1:" }],
    ["a nonterminal event", { ok: false, error: "run_terminal:run1:run.cancel.requested" }],
    ["unrecognized state", { ...live, state: { runId, status: "unregistered_fixture" } }],
    ["terminal refusal for another run", { ok: false, error: "run_terminal:other:run.finished" }],
    ...(action === "question" ? [["empty state", { ...live, state: { runId, status: "" } }]] : []),
  ]) {
    test("Studio does not acknowledge " + action + " with " + invalid, async () => {
      const s = fixture(body, { coordinatorQuestion: action === "question" })
      const message = action === "approve" ? "studio.runRefusal.approveFailed" : "studio.runRefusal.questionFailed"
      assert.deepEqual(await s.send(action), { ok: false, notNeeded: false, message })
      await s.coordinator(action === "question" ? { questionId: "q", optionId: "choice" } : "allow")
      assert.equal(s.rendered(), "studio.coordinator.unavailable")
      if (action === "question") await s.actions.handleSubmitDesktopAgentUserQuestion(answers)
      else await s.actions.handleApproveDesktopAgentApproval("a1", "fs.write")
      assert.deepEqual(s.errors, [message])
      assert.deepEqual(s.reads.map(([id]) => id), [runId])
    })
  }
}

for (const [action, api, body] of [
  ["approve", generated.approveRun, live], ["question", generated.answerQuestion, live],
  ["cancel", generated.cancelRun, { ...live, state: { runId, status: "cancelled" } }],
]) test("Studio requires a final HTTP receipt for " + action + " and still reads legacy replies", async () => {
  const receive = (status, data = body) => api.read(runId, { ok: true, status, json: async () => structuredClone(data) })
  for (const status of [undefined, 200]) assert.deepEqual(await receive(status), body)
  for (const status of [202, 204, 206, "200", null, 500]) {
    const invalid = await receive(status)
    assert.equal(invalid.ok, false, String(status))
    assert.equal(invalid.error, "invalid_agent_protocol_response")
  }
  assert.equal((await receive(200, { ...live, state: { runId, status: "" } })).ok, false)
  const s = fixture(body, { httpStatus: 202 })
  if (action === "cancel") {
    await s.stop()
    assert.deepEqual(s.errors, ["studio.runRefusal.stopUnconfirmed"])
    assert.deepEqual(s.published, [])
  } else {
    assert.equal((await s.send(action)).ok, false)
  }
  assert.equal(s.calls.length, 1)
})

test("Studio keeps simultaneous file and network approvals in event order with their own request references", async () => {
  const {
    findCodevalancheAgentStudioPendingApproval, findCodevalancheAgentStudioOlderPendingApprovals,
    listCodevalancheAgentStudioPendingApprovals,
  } = await import("../../lib/agent/codevalancheAgentStudioPendingApproval.ts")
  const request = (seq, approvalId, scope) => ({
    v: 1, runId, seq, ts: "2026-01-01T00:00:00.000Z", kind: "approval.requested", payloadV: 1,
    payload: { approvalId, scope },
  })
  const events = [request(4, "write_1", "fs.write"), request(7, "network_2", "network")]
  const state = { pendingApprovalIds: ["network_2", "write_1"], toolCalls: [] }
  const cards = listCodevalancheAgentStudioPendingApprovals({
    pendingApproval: findCodevalancheAgentStudioPendingApproval(state, events),
    olderPendingApprovals: findCodevalancheAgentStudioOlderPendingApprovals(state, events),
  })
  assert.deepEqual(cards.map(card => [
    card.approvalId, card.scope, card.expectedRequestEventRef, card.expectedRequestRevision,
  ]), [
    ["write_1", "fs.write", `native-request:${runId}:4`, 4],
    ["network_2", "network", `native-request:${runId}:7`, 7],
  ])
})

test("approval classifies owner and delivery refusals without closing a pending request", async () => {
  for (const error of ["run_terminal", "run_not_found", "run_owner_poisoned", "run_not_live",
    "actor_handed_over", "actor_stopping", "actor_closed", "actor_mailbox_full"]) {
    assert.equal(generated.isActionError("runs.approve", error), true, error)
    const s = fixture({ ok: false, error })
    assert.deepEqual(await s.send("approve"), { ok: false, notNeeded: false, message: "studio.runRefusal.approveFailed" })
  }
})

test("Stop keeps future issue details distinct from known edge failures and lease refusals", async () => {
  const values = generated.operationContracts["runs.cancel"].policy.values
  assert.deepEqual(values.issueCodes, ["invalid_json", "invalid_type", "too_small", "too_big"])
  for (const error of ["run_not_found", "run_owner_poisoned", "run_lease_invalid", "run_lease_held"]) {
    assert.equal(generated.isActionError("runs.cancel", error), true, error)
  }
  for (const code of [...values.issueCodes, "future_detail"]) {
    const body = { ok: false, error: "Invalid request body", issues: [{ code, message: "field", path: ["id"] }] }
    const result = await generated.cancelRun.read(runId, { ok: false, status: 400, json: async () => body })
    assert.deepEqual(result, body)
  }
})
