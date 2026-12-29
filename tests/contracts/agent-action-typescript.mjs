import { formatCodevalancheConversationMarkdownLink, readCodevalancheConversationReference } from "../../lib/codevalanche/workspace/codevalancheConversationLink.ts"
import { composeCodevalanchePastedTextTurn, isCodevalanchePastedTextAttachment } from "../../lib/codevalanche/workspace/codevalanchePastedTextAttachment.ts"
import { formatCodevalanchePeerMessageTurnHeading } from "../../lib/agent/codevalanchePeerMessageTurn.ts"
import { redactSecretLikePlainText } from "../../lib/agent/codevalancheSecretLikeRedaction.ts"
import { isCodevalancheComposerSessionCommand } from "../../lib/ai/codevalancheComposerFollowUpContract.ts"
import { limitApprovalReason } from "../../lib/agent/codevalancheAgentApprovalInput.ts"
import { ProjectsAttentionViewSchema } from "../../lib/projects/codevalancheProjectsAttentionView.ts"
import { buildCodevalancheAgentElicitationContent, readCodevalancheAgentElicitation } from "../../lib/agent/codevalancheAgentElicitation.ts"
import { readCodevalancheAgentStudioAllowAlways } from "../../lib/agent/codevalancheAgentStudioAllowAlways.ts"
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from "../../lib/agent/codevalancheAgentPersistedJson.ts"
import { buildCodevalancheAgentRunControlProjection, readCodevalancheAgentRunControlRevision } from "../../lib/agent/codevalancheAgentRunControlProjection.ts"
import { redactCodevalancheAgentStudioProjectionText } from "../../lib/agent/codevalancheAgentStudioProjectionRedaction.ts"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

// The TypeScript that answered these families is gone. Its answers for
// this seeded corpus are kept: Rust must still give exactly the same bytes.
const frozen = JSON.parse(readFileSync(new URL("../fixtures/agent-actions-frozen-answers.json", import.meta.url), "utf8"))

function frozenAnswer(id) {
  if (!Object.hasOwn(frozen, id)) throw new Error("No frozen answer for " + id)
  return frozen[id]
}

function form(x) {
  // A field editor supplies strings for numeric values, while the wire carries numbers.
  const values = Object.fromEntries(Object.entries(x.content).map(([name, value]) =>
    [name, typeof value === "number" ? String(value) : value]))
  const result = buildCodevalancheAgentElicitationContent(x.fields, values)
  return result.ok ? { content: result.content } : { rejectedField: result.problem.field }
}

// The state after each event was recorded as a digest of its canonical bytes. The Studio still
// builds the control answer itself, here from the state Rust gives.
function replay({ id, input: { events } }, nativeLine) {
  const native = JSON.parse(nativeLine).result
  const digests = frozenAnswer(id)
  if (digests.length !== events.length) throw new Error("Wrong number of frozen states for " + id)
  return events.map((_, index) => {
    const state = native[index]?.state
    const digest = state && createHash("sha256").update(canonical(state)).digest("hex").slice(0, 16)
    if (digest !== digests[index]) return { stateAfter: index + 1, expectedDigest: digests[index] }
    const revision = readCodevalancheAgentRunControlRevision(events.slice(0, index + 1))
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

function evaluate(row, nativeLine) {
  const { family, input: x, id } = row
  switch (family) {
    case "approval":
    case "answerText":
    case "answers":
    case "boundary":
    case "definition":
    case "followUp":
    case "live":
    case "stopPolicy":
    case "stopSnapshot": return frozenAnswer(id)
    case "offer": return readCodevalancheAgentStudioAllowAlways({ allowAlways: JSON.parse(nativeLine).result })
    case "formCard": return x.admission ? sourceCard(x) !== null : readCodevalancheAgentElicitation(JSON.parse(nativeLine).result)
    case "reason": return limitApprovalReason(x.text)
    case "projectCard": return projectCard(JSON.parse(nativeLine).result)
    case "form": return form(x)
    case "approvalState":
    case "questionState":
    case "cancelState": return replay(row, nativeLine)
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
