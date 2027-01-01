import { requestCodevalancheRoute } from "../client-runtime/codevalancheRouteRequest.ts"
import { agentMessageRoutes, type AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"
import { steerPolicy } from "./codevalancheRunSteer.ts"

/** `refused`: the agent has read the message, so there is nothing left to do with it. */
export type UnreadMessageAnswer = "done" | "refused" | "failed"

/** Asks the running agent to read a sent message at once, or to give it back unread. */
export async function requestUnreadMessage(
  message: { runId: string; messageId: string; body: string },
  action: "send_now" | "take_back",
): Promise<UnreadMessageAnswer> {
  const route = agentMessageRoutes["runs.steer"]
  // The engine finds the message by its id; the words only satisfy the route's body.
  const body = { action, messageId: message.messageId, message: message.body.trim() || message.messageId, materials: [] } satisfies AgentMessageRequests["runs.steer"]
  try {
    const response = await requestCodevalancheRoute(route.path(message.runId), {
      method: route.method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(steerPolicy.deadlines.clientAttempt.value),
    })
    const reply: unknown = await response.json()
    if (!reply || typeof reply !== "object" || !("ok" in reply) || !("runId" in reply) || reply.runId !== message.runId) return "failed"
    if (response.ok && reply.ok === true) return "done"
    return "error" in reply && reply.error === "message_not_waiting" ? "refused" : "failed"
  } catch {
    // A lost answer claims nothing.
    return "failed"
  }
}
