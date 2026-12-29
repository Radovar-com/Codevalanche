import type { BrowserList } from "../../../lib/generated/contracts/browser-agent-replies.ts"
import type { CodevalancheBrowserAction } from "../../../lib/desktop/codevalancheDesktopBrowserTools.ts"

export type EmbeddedBrowserCommand = { id: string; workspaceId: string; runId?: string; request?: CodevalancheBrowserAction }

const isObject = (value: unknown): value is object => Boolean(value) && typeof value === "object" && !Array.isArray(value)

/** The desktop browser checks each argument itself and answers an action it does not know; here the request only has to be one. */
function isRequest(value: unknown): value is CodevalancheBrowserAction {
  return isObject(value) && "action" in value && typeof value.action === "string"
}

/** The browser work the engine hands this window. A row without its ids cannot be answered, so it is left out alone. */
export function readEmbeddedBrowserCommands(value: unknown): EmbeddedBrowserCommand[] {
  const answer: Partial<Record<keyof BrowserList<unknown>, unknown>> = isObject(value) ? value : {}
  const rows: readonly unknown[] = Array.isArray(answer.commands) ? answer.commands : []
  return rows.flatMap(row => {
    if (!isObject(row)) return []
    const { id, workspaceId, runId, request }: Partial<Record<keyof EmbeddedBrowserCommand, unknown>> = row
    if (typeof id !== "string" || typeof workspaceId !== "string") return []
    return [{ id, workspaceId, ...(typeof runId === "string" ? { runId } : {}), ...(isRequest(request) ? { request } : {}) }]
  })
}
