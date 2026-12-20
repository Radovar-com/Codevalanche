import { requestCodevalancheRoute, type CodevalancheRouteRequestInit } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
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
