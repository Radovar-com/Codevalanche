import { formatCodevalancheConversationMarkdownLink, readCodevalancheConversationReference } from "../../lib/codevalanche/workspace/codevalancheConversationLink.ts"
import { composeCodevalanchePastedTextTurn, isCodevalanchePastedTextAttachment } from "../../lib/codevalanche/workspace/codevalanchePastedTextAttachment.ts"
import { formatCodevalanchePeerMessageTurnHeading } from "../../lib/agent/codevalanchePeerMessageTurn.ts"
import { redactSecretLikePlainText } from "../../lib/agent/codevalancheSecretLikeRedaction.ts"
import { isCodevalancheComposerSessionCommand } from "../../lib/ai/codevalancheComposerFollowUpContract.ts"
import { parseCodevalancheDesktopNativeApprovalDecisionInput } from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import { limitApprovalReason } from "../../lib/agent/codevalancheAgentApprovalInput.ts"
import { ProjectsAttentionViewSchema } from "../../lib/projects/codevalancheProjectsAttentionView.ts"
import { buildCodevalancheUserQuestionAnswerText } from "../../lib/desktop/codevalancheUserQuestionAnswerText.ts"
import { buildCodevalancheAgentElicitationContent, readCodevalancheAgentElicitation } from "../../lib/agent/codevalancheAgentElicitation.ts"
import { readCodevalancheAgentStudioAllowAlways } from "../../lib/agent/codevalancheAgentStudioAllowAlways.ts"
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from "../../lib/agent/codevalancheAgentPersistedJson.ts"
import { replayCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateReducer.ts"
import { buildCodevalancheAgentRunControlProjection, readCodevalancheAgentRunControlRevision } from "../../lib/agent/codevalancheAgentRunControlProjection.ts"
import { defaultCancelPolicyForCapability, normalizeCodevalancheAgentApprovalEventBoundary } from "../../lib/agent/codevalancheAgentRunPolicyContext.ts"
import { redactCodevalancheAgentStudioProjectionText } from "../../lib/agent/codevalancheAgentStudioProjectionRedaction.ts"
import {
  askCodevalancheAgentLiveUserQuestion, deliverCodevalancheAgentLiveUserQuestionAnswer,
  isValidUserQuestionAnswers, normalizeUserQuestionInterruption,
  readFollowUpUserQuestion, withdrawCodevalancheAgentLiveUserQuestion,
} from "../../lib/agent/codevalancheAgentRunOwnerUserQuestion.ts"
import {
  watchCodevalancheAgentRunAnsweredAtStop, followAbortsExceptStop,
} from "../../compat/motor-node/retained-claude/lib/agent/codevalancheAgentAnsweredStop.ts"

function outcome(fn) {
  try {
    return { value: fn() }
  } catch (error) {
    if (!(error instanceof Error) || error.constructor !== Error) throw error
    return { error: error.message }
  }
}

async function live(x) {
  const controller = new AbortController()
  if (x.aborted) controller.abort()
  const journal = [], deliveries = []
  const pending = askCodevalancheAgentLiveUserQuestion({
    runId: x.run, toolCallId: x.tool, providerId: x.provider, now: () => x.now,
    question: { ...x.request, signal: controller.signal }, pending: () => x.pending,
    append: (_kind, payload) => journal.push(payload),
  }).then(value => ({ value }), error => {
    if (!(error instanceof Error) || error.constructor !== Error) throw error
    return journal.length && error.message === "ask_user_question_withdrawn" ? { withdrawn: true } : { error: error.message }
  })
  for (const action of x.actions) {
    const target = { runId: action.run ?? x.run, requestId: action.requestId ?? x.request.requestId }
    switch (action.kind) {
      case "deliver":
        deliveries.push(deliverCodevalancheAgentLiveUserQuestionAnswer({ ...target, answers: x.answers }))
        break
      case "withdraw":
        deliveries.push(withdrawCodevalancheAgentLiveUserQuestion(target))
        break
      case "abort":
        controller.abort()
        break
      default: throw new Error("Unknown live action")
    }
  }
  return { deliveries, journal, result: await pending }
}

function stopSnapshot(x, id) {
  const controller = new AbortController()
  if (x.pre) controller.abort()
  let current = x
  const isStopRequested = () => current.stop
  const watcher = watchCodevalancheAgentRunAnsweredAtStop({
    runId: id, signal: controller.signal, isStopRequested, hasAnswer: () => current.answer,
  })
  const follower = followAbortsExceptStop(controller.signal, isStopRequested)
  const frame = () => [watcher.answeredAtStop(), follower.aborted]
  const trace = [frame()]
  for (const step of x.steps) {
    current = step
    controller.abort()
    trace.push(frame())
  }
  return trace
}

function form(x) {
  // A field editor supplies strings for numeric values, while the wire carries numbers.
  const values = Object.fromEntries(Object.entries(x.content).map(([name, value]) =>
    [name, typeof value === "number" ? String(value) : value]))
  const result = buildCodevalancheAgentElicitationContent(x.fields, values)
  return result.ok ? { content: result.content } : { rejectedField: result.problem.field }
}

function replay(events) {
  return events.map((_, index) => {
    const prefix = events.slice(0, index + 1)
    const state = replayCodevalancheAgentRunState(prefix)
    const revision = readCodevalancheAgentRunControlRevision(prefix)
    return { state, control: buildCodevalancheAgentRunControlProjection(state, revision) }
  })
}

// A projected card is a producer/reader round trip. The schema must preserve every
// byte of the native object once decoded and canonically encoded again.
function projectCard(request) {
  const parsed = ProjectsAttentionViewSchema.safeParse({
    registryRevision: 1, materializationRevision: 1,
    blocks: [{ blockRef: "b", messageId: "m", conversationId: "c", publicationReceiptRef: "p",
      items: [{ itemId: "i", requestRevision: 1, requestReceiptRef: "r", itemRevision: 1,
        status: "unresolved", label: "fixture", threadId: "t", conversationId: "c", request }] }],
  })
  if (!parsed.success) return { rejected: parsed.error.issues.map(issue => issue.path) }
  return parsed.data.blocks[0].items[0].request
}

function sourceCard(x) {
  const { requestId, serverName, message, mode } = x
  const details = x.sourceUrl ? { url: x.url } : { fields: x.sourceFields ?? [] }
  return readCodevalancheAgentElicitation({ requestId, serverName, message, mode, ...details })
}

export function independentLine({ family, input, id, messageWitness }) {
  if (messageWitness !== undefined) return Buffer.from(canonical({ id, result: messageWitness }) + "\n", "utf8")
  if (family !== "formCard" || (!input.sourceFields && !input.sourceUrl)) return null
  return Buffer.from(canonical({ id, result: sourceCard(input) }) + "\n", "utf8")
}

function evaluate({ family, input: x, id }, nativeLine) {
  switch (family) {
    case "approval": return parseCodevalancheDesktopNativeApprovalDecisionInput(x)
    case "offer": return readCodevalancheAgentStudioAllowAlways({ allowAlways: JSON.parse(nativeLine).result })
    case "formCard": return x.admission ? sourceCard(x) !== null : readCodevalancheAgentElicitation(JSON.parse(nativeLine).result)
    case "reason": return limitApprovalReason(x.text)
    case "projectCard": return projectCard(JSON.parse(nativeLine).result)
    case "boundary": return normalizeCodevalancheAgentApprovalEventBoundary(x.scope, x.boundary)
    case "definition":
    case "followUp": {
      const result = { ok: true, interruption: { request: x.request } }
      const context = { toolCallId: x.tool, providerId: x.provider, now: x.now }
      return family === "definition"
        ? outcome(() => normalizeUserQuestionInterruption({ ...context, result }))
        : readFollowUpUserQuestion(result, { ...context, answeredRequestId: x.answered })
    }
    case "answers": return isValidUserQuestionAnswers(x.questions, x.answers)
    case "answerText": return outcome(() => buildCodevalancheUserQuestionAnswerText(x, x.prefix))
    case "live": return live(x)
    case "form": return form(x)
    case "stopPolicy": return defaultCancelPolicyForCapability(x.capability)
    case "stopSnapshot": return stopSnapshot(x, id)
    case "approvalState":
    case "questionState":
    case "cancelState": return replay(x.events)
    case "redaction": return redactCodevalancheAgentStudioProjectionText(x.text)
    case "sessionCommand": return isCodevalancheComposerSessionCommand(x.message)
    case "providerText": return redactSecretLikePlainText(x.text, { policy: "provider" })
    case "peerLink": return formatCodevalancheConversationMarkdownLink(x)
    case "peerReference": return readCodevalancheConversationReference(x.text)
    case "peerHeading": return formatCodevalanchePeerMessageTurnHeading(x)
    case "pasteAttachment": return isCodevalanchePastedTextAttachment(x)
    case "pasteTurn": return composeCodevalanchePastedTextTurn(x.typed, x.pasted)
    case "canonical": return canonical(x)
    default: throw new Error("Unknown family " + family)
  }
}

export async function typescriptLine(row, nativeLine) {
  const result = await evaluate(row, nativeLine)
  if (result === undefined) throw new Error("No result for " + row.id)
  return Buffer.from(canonical({ id: row.id, result }) + "\n", "utf8")
}
