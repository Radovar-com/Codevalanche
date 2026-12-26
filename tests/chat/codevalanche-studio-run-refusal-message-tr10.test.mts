// Lot G — G1 (TR-10): a Stop, Allow or Deny that comes too late speaks one plain
// sentence from the Studio bundles, never the server's code
// (`run_terminal:<id>:run.cancelled`, `codevalanche_agent_approval_not_pending`),
// and a confirmed Stop takes the run's approval card down at once.
import assert from "node:assert/strict"
import { composerStopTransport } from "../_helpers/composerStopTransport.mts"
import { noteAgentChatPersonStop } from "../../app/studio/_components/containers/agentChatReturnedFollowUp.ts"
import { prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { createRequestId } from "../../lib/observability/requestId.ts"
import fs from "node:fs/promises"
import test, { before } from "node:test"
import { isCodevalancheDesktopAgentRunLiveStatus } from "../../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"

import ts from "typescript"
import { sliceSourceFunction } from "../helpers/agentChatContainerSources.mts"
import { readAgentChatRunAfterAnswer } from "../../app/studio/_components/containers/agentChatRunReadAfterAnswer.ts"
import { createAgentChatRunHandoffOwner } from "../../app/studio/_components/containers/agentChatRunHandoff.ts"
import { sendCodevalancheAgentApprovalAnswer } from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"

import {
  describeAgentChatAnswerRefusal,
  describeAgentChatStopRefusal,
} from "../../app/studio/_components/containers/agentChatRunRefusalMessage.ts"
import {
  createAgentChatAdmissionCancelLatch,
  stopAgentChatDesktopRun,
} from "../../app/studio/_components/containers/agentChatRunReceipts.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import {
  formatCodevalancheStudioFailure,
  readCodevalancheStudioFailureReason,
} from "../../app/studio/_components/codevalancheStudioFailureMessage.ts" // Lot G — G1 (UI-14 part 2)
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import {
  isCodevalancheStudioMessage,
  type CodevalancheStudioDisplayMessage,
} from "../../lib/localization/codevalancheStudioLocalization.ts"

const RAW_CODE = /run_terminal|_not_pending|native_approval_expired|codevalanche_/u

// Every shipped language, loaded in a hook: this file is typechecked with the
// run tests, where the shared helper's top-level await is not allowed.
before(async () => {
  await Promise.all(CODEVALANCHE_UI_LOCALE_TAGS.map((tag) => loadCodevalancheLocaleBundle(tag)))
})

function keyOf(message: unknown) {
  return message && typeof message === "object" && isCodevalancheStudioMessage(message as CodevalancheStudioDisplayMessage)
    ? (message as { key: string }).key
    : message
}

test("Stop on a run that already ended says so in words, whatever event ended it", () => {
  for (const event of ["run.finished", "run.cancelled", "run.failed"]) {
    assert.equal(keyOf(describeAgentChatStopRefusal(`run_terminal:run-7:${event}`)), "studio.remaining.automation.cancel.runNotRunning")
  }
  // Anything else stays what it was: this is not a catch-all that hides real causes.
  assert.equal(describeAgentChatStopRefusal("codevalanche_agent_run_not_found"), null)
  assert.equal(describeAgentChatStopRefusal(undefined), null)
})

test("Allow or Deny that nothing waits for any more is one sentence: the run ended, the request was answered, or its agent is gone", () => {
  for (const response of [
    { error: "run_terminal:run-7:run.cancelled" },
    { error: "run_terminal:run-7:run.finished" },
    { error: "codevalanche_agent_approval_not_pending" },
    // TR-11: the route refuses an answer to a native request whose agent stopped.
    { code: "native_approval_expired", error: "This request is no longer waiting for an answer: the agent that asked has stopped (for example, after a restart). Nothing was allowed or denied." },
  ]) {
    assert.equal(keyOf(describeAgentChatAnswerRefusal(response)), "studio.runRefusal.answerNotNeeded", JSON.stringify(response))
  }
  assert.equal(describeAgentChatAnswerRefusal({ error: "approval_scope_mismatch" }), null)
  assert.equal(describeAgentChatAnswerRefusal({}), null)
})

test("both sentences exist in every interface language and carry no code", () => {
  const english = createCodevalancheTranslator("en")
  for (const key of ["studio.runRefusal.answerNotNeeded", "studio.remaining.automation.cancel.runNotRunning"] as const) {
    for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
      const value = createCodevalancheTranslator(locale).t(key)
      assert.notEqual(value, key, `${locale} ${key}`)
      assert.doesNotMatch(value, RAW_CODE, `${locale} ${key}`)
      if (locale !== "en") assert.notEqual(value, english.t(key), `${locale} ${key} is still English`)
    }
  }
})

test("the Stop receipt hands the container the sentence, not the refusal code", async () => {
  const outcome = await stopAgentChatDesktopRun({
    runId: "run-7",
    response: Promise.resolve({ ok: false, error: "run_terminal:run-7:run.finished" }),
  })
  assert.equal(outcome.stopped, false)
  assert.equal(keyOf(outcome.error), "studio.remaining.automation.cancel.runNotRunning")
})

async function bindStopHandler(input: {
  projection: Record<string, unknown> | null
  cancel: (runId: string) => Promise<unknown>
}) {
  const filename = "app/studio/_components/containers/agentChatStopRunActions.ts"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleStopAgentRun") declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration)
  const projections: unknown[] = [], errors: unknown[] = [], actions: unknown[] = []
  let aborts = 0
  const scope = { workspaceId: "workspace", conversationId: "A", visitGeneration: 1 }
  const bindings = {
    captureGoalScope: () => scope,
    isGoalScopeCurrent: (captured: unknown) => { assert.equal(captured, scope); return true },
    activeConversationKey: "workspace:A",
    getActiveRunContext: () => ({ workspaceId: "workspace", conversationId: "A", conversationKey: "workspace:A" }),
    pauseAgentChatConversationQueue: async () => {},
    activeStudioRunRegistry: { getServerRunId: () => "run-7", getController: () => null, abort: () => { aborts += 1 } },
    desktopAgentProjection: input.projection,
    runningWorkReceipt: undefined,
    viewFor: () => undefined,
    // C0: no journal watch here; the cancel answer confirms the Stop.
    watchDurableStop: undefined,
    prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel,
    codevalancheRouteFetch: composerStopTransport(({ runId }) => input.cancel(runId)),
    readDesktopAgentProjection: () => projections.at(-1) ?? input.projection,
    setDesktopAgentProjection: (projection: unknown) => { projections.push(projection) },
    beginStopFeedback: undefined,
    recovery: undefined,
    readPendingHandoffRunId: undefined,
    refreshQueue: undefined,
    noteAgentChatPersonStop,
    createRequestId,
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    stopAgentChatDesktopRun, fetch: () => {},
    dispatchChatActionForConversation: (_key: string, action: unknown) => { actions.push(action) },
    startTransition: (callback: () => void) => callback(), router: { refresh() {} },
    dispatchCodevalancheStudioWorkspaceFilesChanged: () => {},
    input: { setError: (message: unknown) => { errors.push(message) } },
    AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE: "unconfirmed",
    // 12 Nov 2026: a Stop whose run had ended may stop the run going instead; none here.
    readRunningRuns: undefined, now: undefined, selectAgentChatStopSuccessorRun: () => null, isCodevalancheDesktopAgentRunLiveStatus,
  }
  const code = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handle = new Function(...Object.keys(bindings), `${code}; return handleStopAgentRun`)(...Object.values(bindings))
  return { handle, projections, errors, actions, get aborts() { return aborts } }
}

const APPROVAL = { approvalId: "approval-1", scope: "command", title: "Run npm test" }
const QUESTION = { requestId: "question-1", questions: [{ id: "q1", question: "Which file?" }] }

test("a confirmed Stop takes the run's approval card down now, not at the next 5-second read", async () => {
  const projection = { runId: "run-7", status: "running_external_agent", pendingApproval: APPROVAL, summary: "kept" }
  // Mandate C: the original title remains valid for terminal cancelled.
  // cancel_requested now has a separate stronger live/card-preservation contract.
  const probe = await bindStopHandler({ projection, cancel: async () => ({ ok: true, state: { status: "cancelled" } }) })
  await probe.handle()
  assert.deepEqual(probe.projections, [{ ...projection, pendingApproval: null, pendingUserQuestion: null }])
  assert.deepEqual(probe.errors, [])
})

test("an acknowledged Stop keeps the approval and question cards, stream and running state until terminal truth", async () => {
  const projection = { runId: "run-7", status: "running_external_agent", pendingApproval: APPROVAL, pendingUserQuestion: QUESTION }
  const probe = await bindStopHandler({ projection, cancel: async () => ({ ok: true, state: { status: "cancel_requested" } }) })
  await probe.handle()
  assert.deepEqual(probe.projections, [], "an acknowledgement must not remove a live run's cards")
  assert.equal(projection.pendingApproval, APPROVAL)
  assert.equal(projection.pendingUserQuestion, QUESTION)
  assert.equal(probe.aborts, 0, "the pending owner must not abort its SSE client")
  assert.deepEqual(probe.actions, [], "the pending owner must not dispatch idle")
  assert.deepEqual(probe.errors, [], "an accepted Stop is not a refusal")
})

// TR-10b: the question card is the same kind of card; it goes with the Stop too.
test("a confirmed Stop takes the run's question card down too", async () => {
  const projection = { runId: "run-7", status: "running_external_agent", pendingApproval: null, pendingUserQuestion: QUESTION }
  const probe = await bindStopHandler({ projection, cancel: async () => ({ ok: true, state: { status: "cancelled" } }) })
  await probe.handle()
  assert.deepEqual(probe.projections, [{ ...projection, pendingApproval: null, pendingUserQuestion: null }])
})

test("a confirmed Stop leaves another run's projection, and a card-less one, alone", async () => {
  for (const projection of [
    { runId: "run-older", status: "finished", pendingApproval: APPROVAL, pendingUserQuestion: QUESTION },
    { runId: "run-7", status: "running_external_agent", pendingApproval: null, pendingUserQuestion: null },
    null,
  ]) {
    const probe = await bindStopHandler({ projection, cancel: async () => ({ ok: true, state: { status: "cancelled" } }) })
    await probe.handle()
    assert.deepEqual(probe.projections, [], JSON.stringify(projection))
  }
})

// 28 Nov 2026 (builder, 1.1.77.6): a run that had already ended puts up no band; nothing was left to stop.
test("Stop pressed while the server writes the transcript says nothing and keeps the card as the server has it", async () => {
  const projection = { runId: "run-7", status: "running_external_agent", pendingApproval: APPROVAL }
  const probe = await bindStopHandler({ projection, cancel: async () => ({ ok: false, error: "run_terminal:run-7:run.finished" }) })
  await probe.handle()
  assert.deepEqual(probe.errors, [])
  assert.deepEqual(probe.projections, [], "the press leaves the run's projection as the server last published it")
})

// Lot G — G1 (TR-10b): Allow and Deny, the container's own handlers, over probes.
async function bindAnswerHandler(name: "handleApproveDesktopAgentApproval" | "handleDenyDesktopAgentApproval", refusal: Record<string, unknown>, approvalScope = "terminal.exec") {
  const filename = "app/studio/_components/containers/agentChatDesktopRunControlActions.ts"
  const source = await fs.readFile(filename, "utf8")
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration, name)
  const projections: unknown[] = [], errors: unknown[] = [], sent: string[] = []
  const answer = async ({ runId }: { runId: string }) => { sent.push(runId); return { requestId: "r", ok: false, ...refusal } }
  const scope = { workspaceId: "workspace", conversationId: "A", visitGeneration: 1 }
  const bindings = {
    captureGoalScope: () => scope,
    isGoalScopeCurrent: (captured: unknown) => { assert.equal(captured, scope); return true },
    activeConversationKey: "workspace:A",
    activeStudioRunRegistry: { getServerRunId: () => "run-7", getController: () => null },
    captureModelAuthorityTicket: () => ({}),
    isModelAuthorityTicketCurrent: () => true,
    desktopAgentProjection: { runId: "run-7", status: "cancelled", pendingApproval: { ...APPROVAL, scope: approvalScope } },
    ports: {},
    handoff: createAgentChatRunHandoffOwner().forScope("workspace:A"),
    desktopAgentRunPollReadRef: { current: null },
    readAgentChatRunAfterAnswer,
    approveCodevalancheAgentRun: answer,
    rejectCodevalancheAgentRunApproval: answer,
    // The run as the server has it now: ended, no card.
    restoreCodevalancheAgentStudioRun: async ({ runId }: { runId: string }) => ({ ok: true, projection: { runId, status: "cancelled", pendingApproval: null } }),
    setDesktopAgentProjection: (projection: unknown) => { projections.push(projection) },
    describeAgentChatAnswerRefusal,
    formatCodevalancheStudioFailure, // Lot G — G1 (UI-14 part 2)
    readCodevalancheStudioFailureReason,
    fetch: () => {},
    requestCodevalancheRoute: () => {},
    input: { setError: (message: unknown) => { errors.push(message) } },
    // Projects: the rendered card's request occurrence; APPROVAL carries none, so the factory's value is empty.
    approvalExpectation: () => ({}),
    // The container's resume prompt for an answer nobody waits for; its wording is covered elsewhere.
    unwaitedAnswerPrompt: () => "resume",
  }
  const publicationOwner = sliceSourceFunction(source, "captureAnswerPublicationOwner")
  const answerRead = sliceSourceFunction(source, "captureAnswerRead")
  // The handlers send through the shared answer module (also the DECISIONS list's); its protocol calls are this probe's.
  const client = { approve: answer, reject: answer } as never
  Object.assign(bindings, { followHandedOffRun: async () => undefined,
    sendCodevalancheAgentApprovalAnswer: (input: object) => sendCodevalancheAgentApprovalAnswer({ ...input, client } as never) })
  const code = ts.transpileModule(`${publicationOwner}\n${answerRead}\n${declaration}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handle = new Function(...Object.keys(bindings), `${code}; return ${name}`)(...Object.values(bindings))
  await handle("approval-1", approvalScope)
  return { projections, errors, sent }
}

for (const name of ["handleApproveDesktopAgentApproval", "handleDenyDesktopAgentApproval"] as const) {
  test(`${name}: a legacy command label cannot authorize a native decision`, async () => {
    const probe = await bindAnswerHandler(name, { error: "approval_scope_mismatch" }, "command")
    assert.deepEqual(probe.sent, [])
    assert.deepEqual(probe.projections, [])
  })
  test(`${name}: an answer that comes too late shows the sentence, and the card goes with the reread`, async () => {
    for (const refusal of [
      { error: "run_terminal:run-7:run.cancelled" },
      { error: "codevalanche_agent_approval_not_pending" },
      { code: "native_approval_expired", error: "This request is no longer waiting for an answer: the agent that asked has stopped (for example, after a restart). Nothing was allowed or denied." },
    ]) {
      const probe = await bindAnswerHandler(name, refusal)
      assert.deepEqual(probe.sent, ["run-7"])
      assert.deepEqual(probe.errors.map(keyOf), ["studio.runRefusal.answerNotNeeded"], JSON.stringify(refusal))
      assert.deepEqual(probe.projections, [{ runId: "run-7", status: "cancelled", pendingApproval: null }])
    }
  })

  // Lot G — G1 (UI-14 part 2): any other refusal is the reader's sentence; a
  // machine code is not a reason and is not shown (the server's words would be).
  test(`${name}: any other refusal is the reader's sentence, never the code`, async () => {
    const probe = await bindAnswerHandler(name, { error: "approval_scope_mismatch" })
    const english = createCodevalancheTranslator("en")
    assert.deepEqual(probe.errors, [english.t(name === "handleApproveDesktopAgentApproval" ? "studio.runRefusal.approveFailed" : "studio.runRefusal.denyFailed")])
  })
}
