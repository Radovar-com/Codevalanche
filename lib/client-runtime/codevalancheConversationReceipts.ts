// Envelope validation is generated from the native writers. These adapters
// describe only older wire variants and checks that need the caller's scope.
import { conversationEnvelope } from "../generated/contracts/workspace-routes/conversation-http.ts"
import { readControlReceipt } from "../agent/codevalancheControlReceipt.ts"
import { isRecord } from "../isRecord.ts"

export function conversationCreated(kind: "create" | "fork", status: number | undefined, value: unknown) {
  // The earlier adapter returned 200 and could omit ok.
  return conversationEnvelope(kind, status === 200 ? undefined : status, value, ["ok"])
}

export function conversationList(status: number | undefined, value: unknown, legacy = false) {
  if (!isRecord(value)) return false
  if (value.nextCursor === undefined && value.totalCount === undefined && value.paged === undefined) {
    return conversationEnvelope("list_full", status, value, legacy ? ["ok"] : [])
  }
  // Existing library snapshots need not carry all three pagination hints.
  return conversationEnvelope("list_page", status, value, legacy
    ? ["ok", "nextCursor", "totalCount", "paged"] : ["nextCursor", "totalCount", "paged"])
}

export function conversationListFailure(status: number | null | undefined, value: unknown) {
  if (status === null || status === 0 || status === 405 || status === 501) return "unavailable" as const
  if (isRecord(value) && value.ok !== true && value.conversations == null
    && (value.ok === false || typeof value.error === "string" || typeof value.code === "string")) return "refused" as const
  return status === 404 ? "unavailable" as const : "invalid" as const
}

export async function confirmedConversationMessages(
  response: Response, workspaceId: string, conversationId: string,
  submitted?: readonly { id: string }[],
): Promise<boolean> {
  if (!response.ok) return false
  let body: unknown
  try {
    body = await readControlReceipt(response)
  } catch {
    // Cut short or not JSON: nothing in it confirms the change.
    return false
  }
  if (!isRecord(body) || (body.workspaceId !== undefined && body.workspaceId !== workspaceId) ||
      (body.conversationId !== undefined && body.conversationId !== conversationId)) return false
  if (!submitted) return conversationEnvelope("remove_runs", response.status, body)
  if (!Array.isArray(body.messages)) return false
  // Only newly retained messages are echoed. A replay may legitimately have no rows.
  const variant = body.messages.length ? "append_rows" : "append_empty"
  if (!conversationEnvelope(variant, response.status, body)) return false
  const ids = new Set(submitted.map(row => row.id))
  return body.messages.every((row: unknown) => isRecord(row) && typeof row.id === "string" &&
    row.conversationId === conversationId && ids.delete(row.id))
}
