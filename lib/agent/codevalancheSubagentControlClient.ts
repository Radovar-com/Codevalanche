import { readSubagentReceipt } from "./codevalancheLiveControlReplies.ts"
import { requestCodevalancheRoute } from "../client-runtime/codevalancheRouteRequest.ts"
import { CONTROL_CHILD_ID_SCALARS, CONTROL_MESSAGE_SCALARS, CONTROL_MESSAGE_ID_BYTES } from "../generated/contracts/wire-constants/wire-constants.ts"
import type { AgentScreenData } from "./codevalancheAgentScreen.ts"
import { codevalancheAgentSubagentRequests } from "../generated/contracts/workspace-routes/index.ts"

type Control = { action: "stop" } | { action: "message"; message: string; messageId: string }

function fits(value: string, limit: number) {
  return typeof value === "string" && value.length > 0 && value.length <= limit * 2 &&
    !/[\uD800-\uDFFF]/u.test(value) && Array.from(value).length <= limit
}

/** The controls use the HTTP result. A refusal must keep the message open. */
export function sendSubagentControl(runId: string, childId: string, body: Control): Promise<AgentScreenData<"runs.subagents">> {
  return controlSubagent(runId, childId, body).then(result => result === "accepted")
}

/** The panel tells a finished agent from an unknown one. Everything else keeps the draft. */
export async function controlSubagent(runId: string, childId: string, body: Control): Promise<"accepted" | "finished" | "unknown" | "failed"> {
  if (!body || !fits(childId, CONTROL_CHILD_ID_SCALARS) || (body.action !== "stop" &&
      (body.action !== "message" || !fits(body.message, CONTROL_MESSAGE_SCALARS) || typeof body.messageId !== "string" ||
       body.messageId.length > CONTROL_MESSAGE_ID_BYTES || !/^[a-zA-Z0-9_-]+$/u.test(body.messageId)))) return "failed"
  const request = codevalancheAgentSubagentRequests.POST(runId)
  try {
    const receipt = await readSubagentReceipt(await requestCodevalancheRoute(request.path, {
      method: request.method, headers: { "content-type": "application/json" }, body: JSON.stringify({ childId, ...body }),
    }))
    if (receipt?.ok === true) return "accepted"
    const error = receipt?.error
    if (error === "child_not_running" || error === "run_not_live") return "finished"
    return error === "child_unknown" ? "unknown" : "failed"
  } catch {
    // Preserve the draft on an interrupted request or an unreadable reply.
    return "failed"
  }
}
