"use client"

import { z } from "zod"
import { folderTrust } from "../../../lib/generated/contracts/folder-trust-view.ts"
import { readFields } from "../../../lib/core/keepExtras.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * F1 (security audit, 22 Oct 2026): "Do you trust this folder?", as Claude
 * Code's terminal asks it before it reads a folder's own settings. Nothing
 * asks it before a send any more (owner, 3 Nov 2026: the composer card was
 * excessive); the project menu's checkbox is the only place to answer. The
 * answer is written only by the person's own click and lives in the profile,
 * never in the folder. Without an answer, the server runs Claude without the
 * folder's settings.
 */
export type CodevalancheClaudeFolderTrustState = z.infer<typeof folderTrust>["state"]

const apiPath = (workspaceId: string) => codevalancheRoutePath("/api/codevalanche/workspaces/:param/claude-settings-trust", workspaceId)
// Either field alone still says the answer.
const answer = readFields(folderTrust, {
  ok: z.literal(true),
  trusted: folderTrust.shape.trusted.optional().catch(undefined),
  state: folderTrust.shape.state.optional().catch(undefined),
})
const readState = (body: unknown): CodevalancheClaudeFolderTrustState | null => {
  const { state, trusted } = answer.safeParse(body).data ?? {}
  return state ?? (trusted === undefined ? null : trusted ? "trusted" : "declined")
}

async function fetchCodevalancheClaudeFolderTrust(workspaceId: string, signal?: AbortSignal): Promise<CodevalancheClaudeFolderTrustState | null> {
  try {
    const response = await requestCodevalancheRoute(apiPath(workspaceId), { cache: "no-store", credentials: "same-origin", signal,
      timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
    return response.ok ? readState(await response.json().catch(() => null)) : null
  } catch {
    return null
  }
}

/** The sentence for a refused save, chosen by the route's code (`codevalanche-projects/src/claude_trust.rs`). */
export function codevalancheClaudeFolderTrustFailureKey(code: unknown): CodevalancheStudioLocaleKey {
  return code === "claude_project_trust_unavailable" ? "studio.controls.projectMenu.trustClaudeSettingsUnavailable"
    : code === "claude_project_trust_persist_failed" ? "studio.controls.projectMenu.trustClaudeSettingsNotWritten"
    : "studio.controls.projectMenu.trustClaudeSettingsFailed"
}

/** The saved state, or the sentence that says why the answer was not saved. */
async function saveCodevalancheClaudeFolderTrust(workspaceId: string, trusted: boolean): Promise<CodevalancheClaudeFolderTrustState | { failure: CodevalancheStudioLocaleKey }> {
  try {
    const response = await requestCodevalancheRoute(apiPath(workspaceId), {
      method: "PUT",
      credentials: "same-origin",
      timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trusted }),
    })
    const body: unknown = await response.json().catch(() => null)
    const state = response.ok ? readState(body) : null
    return state ?? { failure: codevalancheClaudeFolderTrustFailureKey(body && typeof body === "object" && "error" in body ? body.error : null) }
  } catch {
    return { failure: codevalancheClaudeFolderTrustFailureKey(null) }
  }
}

/** The project menu's checkbox: read when the menu opens, written by the person's click. */
export function useCodevalancheStudioClaudeSettingsTrust(workspaceId: string, menuOpen: boolean) {
  const [trusted, setTrusted] = useState<boolean | null>(null)
  // The sentence to show under the checkbox when the last answer was not saved.
  const [failed, setFailed] = useState<CodevalancheStudioLocaleKey | null>(null)
  const busy = useRef(false)
  useEffect(() => {
    if (!menuOpen) return
    const controller = new AbortController()
    void fetchCodevalancheClaudeFolderTrust(workspaceId, controller.signal).then((state) => {
      if (!controller.signal.aborted) setTrusted(state === null ? null : state === "trusted")
    })
    return () => controller.abort()
  }, [workspaceId, menuOpen])
  const change = useCallback(async (next: boolean) => {
    if (busy.current) return
    busy.current = true
    setFailed(null)
    const state = await saveCodevalancheClaudeFolderTrust(workspaceId, next)
    busy.current = false
    if (typeof state === "object") setFailed(state.failure)
    else setTrusted(state === "trusted")
  }, [workspaceId])
  return { trusted, failed, change }
}
