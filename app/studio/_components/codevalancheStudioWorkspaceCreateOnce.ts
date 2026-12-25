import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const postWorkspace = (body: object) => requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces"), {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
  timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
})

/** Gives a moved project the folder the person showed; the engine compares the folder itself. */
export const restoreCodevalancheStudioWorkspaceFolder = (body: { readonly name: string; readonly rootDir: string; readonly restoreWorkspaceId: string; readonly confirmFolder?: string }): Promise<Response> => postWorkspace(body)

/**
 * Adding a project from a folder (28 Nov 2026, Ș3).
 *
 * Before, the request had no time limit: an engine that never answered left
 * "Open folder" busy forever. Now it waits 35 s, as long as a local read, and
 * then says in words that Codevalanche was too busy.
 *
 * A request that got no answer may still have made the project. So the
 * request carries a start id, of the kind the New hub already sends, and a
 * second press on the same folder sends the SAME id until the engine answers.
 * The engine then hands back the project it made instead of making a second.
 */
const unansweredStarts = new Map<string, string>()

export async function createCodevalancheStudioWorkspaceOnce(body: { readonly name: string; readonly rootDir?: string } & Record<string, unknown>): Promise<Response> {
  const key = `${body.rootDir ?? ""}\n${body.name}`
  const startRequestId = unansweredStarts.get(key) ?? `csr_${globalThis.crypto.randomUUID()}`
  unansweredStarts.set(key, startRequestId)
  // Opening a folder that is a moved project's own folder opens that project; the engine knows it by the folder, not its name.
  const response = await postWorkspace({ ...body, ...(body.rootDir ? { reopen: true } : {}), startRequestId })
  // An answer, a yes or a no, settles this start; only silence keeps its id.
  unansweredStarts.delete(key)
  return response
}
