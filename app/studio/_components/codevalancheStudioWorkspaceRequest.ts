import { requestCodevalancheRoute, type CodevalancheRouteRequestInit } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { fileReply } from "../../../lib/generated/contracts/workspace-routes/file-snapshot-replies.ts"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"

/**
 * The one place a Studio screen asks a workspace's routes for something.
 *
 * Until 27 Nov 2026 every screen built the address by hand and called `fetch`
 * itself: 130 direct calls in 60 screen files, each with its own copy of the
 * workspace address and of the agent-copy scope. The two pull-request screens
 * held 23 of them. This is that address, written once.
 *
 * It goes through `requestCodevalancheRoute` (28 Nov 2026), so a workspace
 * route has the same time limit and the same clear error when it never
 * answers as every other screen request.
 *
 * `pathAndQuery` starts with `/` and is what follows the workspace in the
 * address: `/git?view=changes`, `/pull-requests/12`. The workspace part comes
 * from the generated route contract (`contracts/workspace_routes.json`).
 */
export function requestCodevalancheWorkspace(workspaceId: string, pathAndQuery: string, init?: CodevalancheRouteRequestInit): Promise<Response> {
  return requestCodevalancheRoute(scopeCodevalancheAgentCopyUrl(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param", workspaceId)}${pathAndQuery}`), init)
}

// The inspector only needs state. A watcher validates the optional hash
// and size separately, so a newer probe must keep all extension fields.
const status = fileReply.Status.body
const observation = status.extend({ probe: status.shape.probe.pick({ state: true }) })

export function readWorkspaceFileProbe(value: unknown, path: string) {
  const { data } = observation.safeParse(value)
  if (!data || "error" in data || data.path !== path) return null
  const { probe, agentCopy = null } = data
  if (probe.state !== "present" && probe.state !== "absent") return null
  if (agentCopy !== null && !agentCopy.trim()) return null
  return { probe, agentCopy }
}
