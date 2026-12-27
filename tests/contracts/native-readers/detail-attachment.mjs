import { getCodevalancheAgentRunEventDetail } from "../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { eventReadPolicy } from "../../../lib/agent/codevalancheEventReads.ts"
import { readWorkspacePaste } from "../../../lib/agent/codevalancheWorkspaceAttachments.ts"

function synthetic({ status, body }) {
  if ([204, 205, 304].includes(status)) return new Response(null, { status })
  return Response.json(body, { status })
}

// These are the requests from reads/detail_contract.rs::emission::samples.
function detailRequest({ index }) {
  const bound = index === 0 || index === 5
  const ref = { runId: "run_1", seq: index === 4 ? 2 : 1 }
  if (bound) ref.journalLogId = index === 5 ? "other" : "journal"
  const offset = index === 6 ? eventReadPolicy.limits.cursor.value : bound && index !== 5 ? 1 : 0
  return { ref, offset }
}

export async function consume(id, sample) {
  if (id === "runs.events.detail") {
    const { ref, offset } = detailRequest(sample)
    const result = await getCodevalancheAgentRunEventDetail(ref, offset, async () => synthetic(sample))
    if (result.ok) return "ok"
    // The local header validator returns only ok and error. The envelope
    // parser supplies a requestId even for a historical native refusal.
    return !Object.hasOwn(result, "requestId") || result.error === eventReadPolicy.errors[3]
      ? "invalid" : "refusal"
  }
  if (id === "chatAttachments.read") {
    // This fixture counts only complete bytes as a successful read.
    const result = await readWorkspacePaste(async () => synthetic(sample), "fixture", "asset", undefined)
    return result.ok ? "ok" : "invalid"
  }
  throw new RangeError("Unsupported operation " + id)
}
