import { requestCodevalancheRoute } from "../client-runtime/codevalancheRouteRequest.ts"
import type { AgentScreenData } from "./codevalancheAgentScreen.ts"
import { codevalancheAgentSubagentRequests } from "../generated/contracts/workspace-routes/index.ts"

type Control = { action: "stop" } | { action: "message"; message: string; messageId: string }

/** The controls use the HTTP result. A refusal must keep the message open. */
export function sendSubagentControl(runId: string, childId: string, body: Control): Promise<AgentScreenData<"runs.subagents">> {
  const request = codevalancheAgentSubagentRequests.POST(runId)
  return requestCodevalancheRoute(request.path, {
    method: request.method, headers: { "content-type": "application/json" }, body: JSON.stringify({ childId, ...body }),
  }).then(response => response.ok, () => false)
}
