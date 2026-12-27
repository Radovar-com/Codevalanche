// Rust samples(), zero-based. The only transport returns an in-memory Response.

import { observeCodevalancheAgentRunStream } from "../../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { readWorkspaceAttachment } from "../../../lib/agent/codevalancheChatAttachments.ts"
import { getCodevalancheAgentRunEventsPage, getCodevalancheAgentRunEventsSince } from "../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { readCodevalancheAgentRunEventsPage } from "../../../lib/agent/codevalancheAgentRunEventsPage.ts"
import { createEmptyCodevalancheChatKernelState } from "../../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { eventReadPolicy } from "../../../lib/agent/codevalancheEventReads.ts"

const runId = "r"
const rows = new Map([["runs.observe", 6], ["runs.events", 8], ["chatAttachments.upload", 13]])
function response(status, body) {
  return [204, 205, 304].includes(status) ? new Response(null, { status }) : Response.json(body, { status })
}

// Fixed, independent of the returned summary. Refusals need no valid echo.
function uploadRequest(index) {
  if (index === 0) return ["batch", { fileName: "a\u2028🙂.png", mimeType: "image/png", sizeBytes: 17, kind: "image" }]
  if (index === 1) return ["other", { fileName: "drawing.svg", mimeType: "image/svg+xml", sizeBytes: 10485760, kind: "document" }]
  return ["batch", { fileName: "photo.png", mimeType: "image/png", kind: "image" }]
}

// reads/events_tests.rs emits fragments, not complete HTTP responses.
// requestId, runId, runtimeTruth, head state and the control wrapper are synthetic.
// Keep all fragment fields (including missing fields and the seq-only event rows) as supplied.
function wrap(index, body) {
  const identity = { requestId: "req_1", runId }
  if (index >= 6) return {
    ...identity, ok: true, runtimeTruth: {}, events: [], control: body,
    ...(index === 6 ? { nativeTerminalOutcome: "failed" } : {}),
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body
  return {
    ...identity,
    ...(index <= 2 ? { runtimeTruth: {} } : {}),
    ...(index === 0 ? { state: { ...createEmptyCodevalancheChatKernelState(), runId, status: "running" } } : {}),
    ...body,
  }
}

// Diagnostics expose the real transport verdict separately from a subsequent page read.
export async function inspect(id, { status, body, index }) {
  if (!rows.has(id) || !Number.isInteger(index) || index < 0 || index >= rows.get(id))
    throw new RangeError("Unknown fixture " + id + "#" + index)
  if (id === "chatAttachments.upload") {
    const result = await readWorkspaceAttachment(response(status, body), ...uploadRequest(index))
    // The workspace reader also turns invalid success summaries into generic refusals.
    return { result, verdict: result.ok ? "ok" : "refusal" }
  }
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return response(status, id === "runs.events" ? wrap(index, body) : body)
  }
  if (id === "runs.observe") {
    const result = await observeCodevalancheAgentRunStream(runId, {
      afterSeq: 0, fetchImpl, onEvent() { throw new Error("Unexpected SSE event") },
    })
    if (calls !== 1) throw new Error("Observation fixture was not replayed exactly once")
    // These are pre-stream JSON refusals only. No successful SSE exchange is simulated.
    return { result, verdict: result.kind === "unavailable" && result.status === status && status >= 400
      ? "refusal" : "invalid" }
  }
  // Feed even the cursor/size refusal bodies through a valid local request.
  const afterSeq = index === 1 || index === 2 || index === 5 ? 1 : 0
  const pageSize = index === 1 || index === 2 ? 2 : 1
  const result = index >= 6
    ? await getCodevalancheAgentRunEventsSince(runId, index === 6 ? 12 : 0, fetchImpl, { projection: "control" })
    : await getCodevalancheAgentRunEventsPage(runId, afterSeq, fetchImpl, { pageSize })
  if (calls !== 1) throw new Error("Event fixture was not replayed exactly once")
  const verdict = result.ok ? "ok" : result.error === eventReadPolicy.errors[3] ? "invalid" : "refusal"
  if (!result.ok || index >= 6) return { result, verdict }
  const page = readCodevalancheAgentRunEventsPage(result.page, { runId, afterSeq, pageSize })
  return { result, verdict, page }
}

export async function consume(id, { status, body, index }) {
  return (await inspect(id, { status, body, index })).verdict
}
