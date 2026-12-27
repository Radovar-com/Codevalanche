import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { getRecoveryState, invalidRunId, recoveryPolicy } from "../../lib/agent/codevalancheRunRecoveryRead.ts"
import { choicePolicy, choicePrompt, choiceRefusal, choiceResult } from "../../lib/agent/codevalancheRunCommands.generated.ts"
import { parseCodevalancheAgentProtocolResponse } from "../../lib/agent/codevalancheAgentProtocolParsers.ts"
import { readAgentChatQueueSnapshot } from "../../app/studio/_components/containers/agentChatQueueSnapshotBoundary.ts"

const source = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
const studio = name => source("app/studio/_components/" + name)
const controls = name => studio("containers/" + name + ".ts")
const part = (text, start, end) => {
  const a = text.indexOf(start), b = end ? text.indexOf(end, a) : text.length
  assert.ok(a >= 0 && b > a, start)
  return text.slice(a, b)
}
function isolate(parts, expose = "") {
  const code = stripTypeScriptTypes(parts.join("\n")).replace(/^export /gmu, "")
  return ports => Function(...Object.keys(ports), code + "\n" + expose)(...Object.values(ports))
}

const timeline = isolate([
  part(studio("CodevalancheResponseTimeline.tsx"), "useEffect(() => {\n    if (!interruptedRunId", "// Lane ST:"),
])
function row() {
  const ui = { calls: [], choices: ["keep"], notice: "keep" }
  timeline({
    useEffect: effect => { ui.dispose = effect() },
    startVisibleCompletionScheduledBrowserPoll: (read, ms) => {
      ui.poll = ms
      ui.read = reply => { ui.reply = reply; return read() }
      return () => { ui.stopped = true }
    },
    interruptedRunId: "run", recoveryPartId: "row", recoveryReadKey: "key",
    agentMessageRoutes, recoveryPolicy, getRecoveryState,
    requestCodevalancheRoute: async (path, init) => { ui.calls.push([path, init]); return ui.reply() },
    setRecoveryRead: value => { ui.choices = value.choices },
    setRecoveryNoticePartId: fn => { ui.notice = fn(ui.notice) },
  })
  return ui
}

test("runs.recoveryState reaches the timeline poll with legacy and mixed choices", async () => {
  const ui = row()
  assert.equal(ui.poll, recoveryPolicy.deadlines.poll.value)
  await ui.read(() => Response.json({ ok: true, runId: "run", outcomeUnknown: true, choices: ["verify", false, "future", "stop"] }))
  assert.deepEqual(ui.calls, [[agentMessageRoutes["runs.recoveryState"].path("run"),
    { method: "GET", cache: "no-store", timeoutMs: recoveryPolicy.deadlines.clientAttempt.value }]])
  assert.deepEqual(ui.choices, ["verify", "stop"])
  assert.equal(ui.notice, "unknown:row")
  await ui.read(() => Response.json({ ok: true }))
  assert.equal(ui.choices, undefined)
  assert.equal(ui.notice, null)
  await ui.read(() => new Response(null, { status: 403 }))
  assert.deepEqual(ui.choices, [])
})

test("runs.recoveryState distinguishes initial legacy reads from withdrawn choices in the same poll", async () => {
  const ui = row()
  const legacy = () => Response.json({ ok: true, outcomeUnknown: false })
  await ui.read(legacy)
  assert.equal(ui.choices, undefined)
  for (const empty of [() => Response.json({ ok: true, choices: [] }), () => new Response(null, { status: 403 })]) {
    await ui.read(empty)
    await ui.read(legacy)
    assert.deepEqual(ui.choices, [])
    await ui.read(() => Response.json({ ok: true, choices: ["stop"] }))
    assert.deepEqual(ui.choices, ["stop"])
  }
})

test("runs.recoveryState does not clear an uncertain outcome on a choices-only update", async () => {
  const ui = row()
  await ui.read(() => Response.json({ ok: true, outcomeUnknown: true, choices: ["verify"] }))
  await ui.read(() => Response.json({ ok: true, choices: ["verify"] }))
  assert.equal(ui.notice, "unknown:row")
  await ui.read(() => Response.json({ ok: true, outcomeUnknown: false, choices: ["verify"] }))
  assert.equal(ui.notice, null)
})

for (const [label, reply] of [
  ["foreign run", () => Response.json({ ok: true, runId: "other", choices: ["stop"] })],
  ["conflicting code", () => Response.json({ ok: true, code: "busy" })],
  ["conflicting error code", () => Response.json({ ok: true, errorCode: "denied" })],
  ["incomplete status", () => Response.json({ ok: true }, { status: 202 })],
  ["refusal", () => Response.json({ ok: false, error: "busy" }, { status: 503 })],
  ["broken JSON", () => new Response("{")],
  ["interrupted read", () => { throw new DOMException("cancelled", "AbortError") }],
]) test("runs.recoveryState preserves the displayed choices on " + label, async () => {
  const ui = row()
  await ui.read(reply)
  assert.deepEqual(ui.choices, ["keep"])
  assert.equal(ui.notice, "keep")
})

test("runs.recoveryState ignores an answer arriving after the poll is disposed", async () => {
  const ui = row()
  const read = ui.read(() => Response.json({ ok: true, choices: [] }))
  ui.dispose()
  await read
  assert.equal(ui.stopped, true)
  assert.deepEqual(ui.choices, ["keep"])
})

const choose = isolate([
  part(source("lib/agent/codevalancheAgentProtocolClient.ts"), "export async function requestCodevalancheAgentRunRecovery(", "export async function answerCodevalancheAgentUserQuestion("),
  part(controls("agentChatInterruptedRunChoice"), "const AGENT_CHAT_INTERRUPTED_RUN_CHOICE_BOUND_MS"),
  part(controls("agentChatDesktopRunControlActions"), "async function handleRecoverDesktopAgentRun(", "async function handleSubmitDesktopAgentUserQuestion("),
], "return handleRecoverDesktopAgentRun")

function recovery(reply, restored = null) {
  const ui = { requests: [], restores: [], transfers: [], dispatches: [], current: true }
  ui.act = choose({
    agentMessageRoutes, choicePolicy, choicePrompt, choiceRefusal, choiceResult, invalidRunId, recoveryPolicy,
    parseCodevalancheAgentProtocolResponse, createCodevalancheAgentProtocolRequestId: () => "req",
    desktopAgentProjection: null, captureModelAuthorityTicket: () => ({}), captureAnswerPublicationOwner: () => () => ui.current,
    handoff: { beginRequest: () => "h" }, translateCodevalancheStudioMessage: x => x, createCodevalancheStudioMessage: () => "Resume",
    setTimeout: (expire, ms) => { ui.expire = expire; ui.deadline = ms; return 1 },
    clearTimeout: () => { ui.cleared = true },
    requestCodevalancheRoute: async (url, init) => { ui.requests.push([url, init]); return reply(ui) },
    restoreCodevalancheAgentStudioRun: async ({ runId }) => { ui.restores.push(runId); return restored },
    followHandedOffRun: async (id, next) => { ui.transfers.push([id, next]) },
    setDesktopAgentProjection: value => { ui.projection = value },
    dispatch: action => ui.dispatches.push(action), activeConversationKey: "sales",
    shouldAgentChatPollRefreshSettledRun: () => false, didCodevalancheDesktopAgentRunSettle: () => true,
    readCodevalancheAgentStudioLifecycleStatus: p => p.status, activeStudioRunRegistry: { isActive: () => false },
  })
  return ui
}
test("runs.recover carries the submitted decision through the screen and follows only its handoff", async () => {
  const ui = recovery(() => Response.json({ ok: true, runId: "run", nextRunId: "next",
    state: { runId: "run", recovery: { handoffRunId: "next" } } }))
  await ui.act("continue", "run")
  assert.equal(ui.deadline, choicePolicy.deadlines.clientAttempt.value)
  assert.equal(ui.cleared, true)
  assert.deepEqual(ui.transfers, [["run", "next"]])
  assert.equal(ui.requests.length, 1)
  const [[url, init]] = ui.requests
  assert.equal(url, agentMessageRoutes["runs.recover"].path("run"))
  assert.equal(init.method, "POST")
  assert.deepEqual(JSON.parse(init.body), { id: "req", decision: "continue", displayPrompt: "Resume" })
  assert.equal(init.signal.aborted, false)
  const legacy = recovery(() => ({ ok: true, json: async () => ({ ok: true, nextRunId: "legacy" }) }))
  await legacy.act("repeat", "run")
  assert.deepEqual(legacy.transfers, [["run", "legacy"]])
})

const carried = { ok: true, runId: "run", nextRunId: "next" }
for (const [label, reply] of [
  ["incomplete status", () => Response.json(carried, { status: 202 })],
  ["decision mismatch", () => Response.json({ ...carried, decision: "stop" })],
  ["conflicting code", () => Response.json({ ...carried, code: "busy" })],
  ["conflicting error code", () => Response.json({ ...carried, errorCode: "denied" })],
  ["foreign run", () => Response.json({ ...carried, runId: "other" })],
  ["conflicting handoff", () => Response.json({ ...carried, state: { runId: "run", recovery: { handoffRunId: "other" } } })],
  ["foreign state", () => Response.json({ ...carried, state: { runId: "other" } })],
  ["self handoff", () => Response.json({ ...carried, nextRunId: "run" })],
  ["refusal", () => Response.json({ ok: false, error: "failed" }, { status: 409 })],
  ["broken JSON", () => new Response("{")],
  ["late body", ui => ({ ok: true, status: 200, json: async () => { ui.expire(); return carried } })],
  ["interrupted transport", ui => { ui.expire(); throw new DOMException("cancelled", "AbortError") }],
]) test("runs.recover reads the run again without a second POST on " + label, async () => {
  const ui = recovery(reply)
  assert.equal(await ui.act("continue", "run"), "did_not_start")
  assert.equal(ui.requests.length, 1)
  assert.deepEqual(ui.transfers, [])
  assert.deepEqual(ui.restores, ["run"])
  if (label === "late body") assert.equal(ui.requests[0][1].signal.aborted, true)
})
test("runs.recover retains the unknown outcome and ignores a replaced screen", async () => {
  const ui = recovery(() => Response.json({ ok: false, error: choicePolicy.errors[1] }))
  assert.equal(await ui.act("verify", "run"), "outcome_unknown")
  const late = recovery(state => { state.current = false; return Response.json(carried) })
  await late.act("continue", "run")
  assert.deepEqual(late.transfers, [])
})

test("runs.recover accepts stop and follows a delayed handoff only on the requested run", async () => {
  const projection = { runId: "run", status: "cancelled" }
  const stopped = recovery(() => Response.json({ ok: true, runId: "run", state: projection }), { ok: true, projection })
  await stopped.act("stop", "run")
  assert.equal(stopped.projection, projection)
  assert.deepEqual(stopped.dispatches, [{ type: "chat/setRunning", isRunning: false }])
  const restored = (runId, handoffRunId) => recovery(() => new Response(null, { status: 409 }), {
    ok: true, projection: { ...projection, runId, recovery: { handoffRunId } },
  })
  const later = restored("run", "next")
  await later.act("repeat", "run")
  assert.deepEqual(later.transfers, [["run", "next"]])
  for (const [id, next] of [["other", "next"], ["run", "run"], ["run", " next "]]) {
    const ui = restored(id, next)
    await ui.act("repeat", "run")
    assert.deepEqual(ui.transfers, [])
    assert.notEqual(ui.projection?.runId, "other")
  }
})

const hook = controls("agentChatQueueAuthorityHook")
const authority = controls("agentChatQueueAuthorityClient")
const steer = source("lib/agent/codevalancheRunSteer.ts")
const queuedScreen = isolate([
  part(steer, "export const steerPolicy =", "const actions ="),
  part(steer, "export function steerMessageId(", "// This checks"),
  part(source("lib/agent/codevalancheRunQueuedSteer.ts"), "export const queuedSteerPolicy ="),
  part(authority, "async function readQueueReply(", "export async function submitQueueIntent("),
  part(authority, "export async function submitQueuedSteerIntent(", "function parseQueueDispositionReceipt("),
  part(authority, "export function isAgentChatQueueAuthorityScopeCurrent(", "export async function runAgentChatQueueScopeFencedContinuation"),
  part(authority, "export function resolveStudioQueuedSteerNotice(", "export type StudioQueuedSteerAction"),
  part(controls("agentChatQueuedSteerFeedback"), "export function resolveStudioQueuedSteerFeedback("),
  part(controls("agentChatFollowUpQueueActions"), "export function createAgentChatQueuedSteerActions("),
  part(hook, "const unavailableSteer =", "return {\n    refresh:"),
  "const queueAuthority = {",
  part(hook, "steerQueuedPromptByPromptId: async", "claimHeadForSend: async"),
  "}",
], "return { ...createAgentChatQueuedSteerActions({ ...ports, queueAuthority }), policy: queuedSteerPolicy }")

function queue(reply, stale = false) {
  const ui = { calls: [], snapshots: [], events: [], notices: [], refused: [], refreshes: 0 }
  const renderScope = { workspaceId: "shop", conversationId: "sales", authorityKey: "q" }
  const prompt = { id: "prompt", body: "Subtotal" }
  ui.screen = queuedScreen({
    agentMessageRoutes, readAgentChatQueueSnapshot, renderScope,
    scopeRef: { current: stale ? { ...renderScope, conversationId: "other" } : renderScope },
    publisherRef: { current: {
      rows: () => new Map([["prompt", { rowId: "pqr_row" }]]),
      publishedSnapshot: () => ({ steering: [{ rowId: "pqr_row", payload: prompt, delivery: { runId: "run" } }] }),
    } },
    ingest: s => ui.snapshots.push(s), onRefusedRef: { current: reason => ui.refused.push(reason) },
    refreshQuietly: async () => { ui.refreshes++ }, markLocalFallback: () => {},
    codevalancheRouteFetchWithin: ms => async (url, init) => { ui.calls.push({ ms, url, init }); return reply() },
    agentChatRunEntrySelection: () => ({}), studioT: key => key,
    ports: {
      activeConversationKey: "sales", getConversationChatState: () => ({ queuedPrompts: [prompt] }),
      chat: {}, readWorkingRunId: () => "run",
      dispatchChatActionForConversation: (key, action) => ui.events.push({ key, ...action }),
      setStudioFeedbackToast: toast => ui.notices.push(toast),
    },
  })
  return ui
}

const scope = { workspaceId: "shop", conversationId: "sales" }
const sent = { ...scope, runId: "run", rowId: "pqr_row", promptId: "prompt", deliveryId: "prompt", action: "steer" }
const receipt = { ok: true, status: "delivered", messageId: "desktop-run-steer:run:prompt", reason: null,
  createdAt: "now", body: "Confirmed", snapshot: { ...scope, queueGeneration: "pqg_1", sequence: 1, rows: [], claims: [] } }
test("runs.queuedSteer publishes the verified row in the original conversation", async () => {
  const ui = queue(() => Response.json({ ...receipt, ...sent }))
  assert.equal(await ui.screen.handleSteerQueuedPrompt("prompt"), "delivered")
  assert.equal(ui.calls.length, 1)
  const [{ ms, url, init }] = ui.calls
  assert.equal(ms, ui.screen.policy.deadlines.clientAttempt.value)
  assert.equal(url, agentMessageRoutes["runs.queuedSteer"].path)
  assert.equal(init.method, "POST")
  assert.deepEqual(JSON.parse(init.body), sent)
  assert.equal(ui.snapshots[0].sequence, 1)
  assert.deepEqual(ui.events, [{ key: "sales", type: "chat/addLocalEntries", entries: [
    { id: receipt.messageId, role: "user", title: "You", body: "Confirmed", createdAt: "now" },
  ] }])
  assert.equal(ui.notices[0].presentation, "announcement")
  const old = queue(() => Response.json({ ...receipt, snapshot: { ...receipt.snapshot, workspaceId: "elsewhere" } }))
  assert.equal(await old.screen.handleSteerQueuedPrompt("prompt"), "delivered")
  assert.deepEqual(old.snapshots, [null])
  assert.equal(old.events.length, 1)
})
for (const [label, reply] of [
  ...[...Object.keys(sent), "messageId"].map(key => [key, () => Response.json({ ...receipt, [key]: "other" })]),
  ["false success", () => Response.json({ ...receipt, ok: false })],
  ["incomplete status", () => Response.json(receipt, { status: 202 })],
  ["refusal", () => Response.json(receipt, { status: 409 })],
  ["conflicting code", () => Response.json({ ...receipt, code: "busy" })],
]) test("runs.queuedSteer cannot claim delivery with mismatched " + label, async () => {
  const ui = queue(reply)
  assert.equal(await ui.screen.handleSteerQueuedPrompt("prompt"), "unavailable")
  assert.equal(ui.calls.length, 1)
  assert.deepEqual(ui.events, [])
  assert.deepEqual(ui.snapshots, [null])
  assert.equal(ui.notices[0].kind, "error")
})

test("runs.queuedSteer reports uncertainty once for a lost or broken reply and never sends from stale scope", async () => {
  for (const reply of [() => new Response("{"), () => { throw new DOMException("late", "TimeoutError") }]) {
    const ui = queue(reply)
    assert.equal(await ui.screen.handleSteerQueuedPrompt("prompt"), "uncertain")
    assert.equal(ui.calls.length, 1)
    assert.equal(ui.refreshes, 1)
    assert.deepEqual(ui.events, [])
    assert.equal(ui.notices[0].message, "studio.queue.steerUncertain")
  }
  const stale = queue(() => Response.json(receipt), true)
  assert.equal(await stale.screen.handleSteerQueuedPrompt("prompt"), "unavailable")
  assert.equal(stale.calls.length, 0)
  const refused = queue(() => Response.json({ ok: false, status: "refused" }, { status: 409 }))
  assert.equal(await refused.screen.handleSteerQueuedPrompt("prompt"), "refused")
  assert.equal(refused.refused.length, 1)
  assert.deepEqual(refused.events, [])
})
test("runs.queuedSteer supports stored delivery and discard receipts for pending decisions", async () => {
  const resend = queue(() => Response.json({ ...receipt, messageId: "desktop-run-steer:run:prompt.r1" }))
  await resend.screen.handleDecideQueuedSteer("resend", "prompt")
  assert.equal(resend.events[0].entries[0].id, "desktop-run-steer:run:prompt.r1")
  const discard = queue(() => Response.json({ ok: true, status: "discarded" }))
  await discard.screen.handleDecideQueuedSteer("discard", "prompt")
  assert.deepEqual(discard.events, [])
  assert.equal(discard.notices[0].presentation, "announcement")
  for (const [ui, action] of [[resend, "resend"], [discard, "discard"]]) {
    assert.deepEqual(JSON.parse(ui.calls[0].init.body), { ...scope, rowId: "pqr_row", runId: "run", action })
  }
})
