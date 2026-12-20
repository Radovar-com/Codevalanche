/** The renderer's side of the disk cleanup: one fixed same-origin route of the local sidecar. */

import type { CodevalancheDiskCleanupReport } from "./codevalancheDiskCleanup.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

const ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/disk-cleanup")

export type CodevalancheDiskCleanupState =
  | { readonly ok: true; readonly enabled: false }
  | { readonly ok: true; readonly enabled: true; readonly usage: CodevalancheDiskCleanupReport; readonly last: CodevalancheDiskCleanupReport | null }
  | { readonly ok: false }

type CleanupFetch = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; cache?: RequestCache }) => Promise<{ ok: boolean; json(): Promise<unknown> }>
const defaultFetch: CleanupFetch = (input, init) => globalThis.fetch(input, { ...init, credentials: "same-origin" })

export async function readCodevalancheDiskCleanupState(fetchImpl: CleanupFetch = defaultFetch): Promise<CodevalancheDiskCleanupState> {
  try {
    const response = await fetchImpl(ENDPOINT, { method: "GET", cache: "no-store" })
    const body = await response.json() as { ok?: unknown; enabled?: unknown; usage?: unknown; last?: unknown }
    if (body?.ok !== true) return { ok: false }
    if (body.enabled !== true || !body.usage) return { ok: true, enabled: false }
    return { ok: true, enabled: true, usage: body.usage as CodevalancheDiskCleanupReport, last: (body.last ?? null) as CodevalancheDiskCleanupReport | null }
  } catch {
    return { ok: false }
  }
}

export async function runCodevalancheDiskCleanupFromSettings(fetchImpl: CleanupFetch = defaultFetch): Promise<CodevalancheDiskCleanupReport | null> {
  try {
    const response = await fetchImpl(ENDPOINT, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ action: "run" }) })
    const body = await response.json() as { ok?: unknown; report?: unknown }
    return body?.ok === true && body.report ? body.report as CodevalancheDiskCleanupReport : null
  } catch {
    return null
  }
}
