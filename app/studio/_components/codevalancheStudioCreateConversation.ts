import { readCreatedConversation } from "../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { codevalancheCreateWorkspaceConversationRequest } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/** A saved conversation, for a tool that keeps its work by the conversation's id. `null` when it was not made. */
export async function createCodevalancheStudioConversation(fetcher: typeof fetch, workspaceId: string, title: string): Promise<string | null> {
  const request = codevalancheCreateWorkspaceConversationRequest(workspaceId)
  const response = await fetcher(request.path, { method: request.method,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ title, idempotencyKey: crypto.randomUUID() }) })
  const payload = readCreatedConversation(response.ok, await response.json().catch(() => null), { workspaceId }, response.status)
  return response.ok ? payload.conversation?.id ?? null : null
}
