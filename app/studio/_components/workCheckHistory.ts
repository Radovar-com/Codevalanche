import { getCodevalancheSessionSnapshot } from "../../../lib/codevalanche/session/codevalancheSessionStore.ts"
import { codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"
import { resolveCodevalancheWindowWebStorage } from "../../../lib/ui/codevalancheRenamedWebStorage.ts"
import type { rememberChecks } from "./workChecks.ts"

type Reference = Parameters<typeof rememberChecks>[1]
const request = codevalancheRouteFetchWithin()

function key() {
  const { authorized, session } = getCodevalancheSessionSnapshot()
  return authorized && session ? "codevalanche-work-checks:v1:" + JSON.stringify([session.tenantId,session.userId]) : null
}

export function selectionScope(scope: string) {
  return JSON.stringify([key(), scope])
}

function records(id: string): Array<{ scope: string; ref: Reference }> {
  try {
    const raw = resolveCodevalancheWindowWebStorage()?.getItem(id)
    if (!raw || raw.length > 128 * 1024) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.slice(-24).filter(item => typeof item?.scope === "string"
      && typeof item.ref?.runId === "string" && item.ref.runId && item.ref.runId.length <= 200
      && Number.isSafeInteger(item.ref.at) && Array.isArray(item.ref.steps) && item.ref.steps.length
      && item.ref.steps.every((step: unknown) => typeof step === "string" && step.length <= 256)) : []
  } catch { return [] }
}

// Persist pointers only. Status and test titles must come from the runs themselves.
export function saveChecks(scope: string, ref: Reference) {
  const id = key()
  if (!id) return
  const items = records(id).filter(item => item.scope !== scope).slice(-23)
  items.push({ scope, ref })
  try {
    resolveCodevalancheWindowWebStorage()?.setItem(id, JSON.stringify(items))
  } catch { /* The in-memory selection is still available. */ }
}

export async function restoreChecks(scope: string, runId: string, at: number, signal: AbortSignal) {
  const id = key()
  const ref = id && records(id).find(item => item.scope === scope)?.ref
  if (!ref || ref.runId === runId || !(ref.at < at)) return null
  // A local pointer cannot authorize a comparison with another conversation.
  return await runInScope(scope, ref.runId, signal) && key() === id ? ref : null
}

export async function runInScope(scope: string, runId: string, signal: AbortSignal): Promise<boolean> {
  const response = await request(agentMessageRoutes["runs.read"].path(runId), { signal, cache:"no-store" })
  const data = await response.json()
  const workspace = data?.state?.workspace
  return Boolean(!signal.aborted && response.ok && data?.ok === true && data.runId === runId
    && data.state?.runId === runId && workspace?.id && workspace.conversationId
    && JSON.stringify([workspace.id,workspace.conversationId]) === scope)
}
