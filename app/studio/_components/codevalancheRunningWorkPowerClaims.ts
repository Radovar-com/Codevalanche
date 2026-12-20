import type { CodevalancheRunningWorkItem } from "@/lib/agent/codevalancheAgentRunningWork.ts"
import type { CodevalancheDesktopPowerClaimInput } from "@/lib/desktop/codevalancheDesktopPowerActivity.ts"

/**
 * R2-9 — "Keep this PC awake during active tasks" counts every active run of
 * the profile, not only the run of the conversation on screen.
 *
 * The only agent-run claim used to come from the open conversation's
 * optimistic `isRunningAgent` flag: switch to another chat, or reload, and
 * Windows was allowed to sleep in the middle of a long run. The Running list
 * (`/agent/running`, the same truth the restart gate reads) knows every run
 * of this profile, so each live row becomes a claim keyed by its run id — the
 * id the native host also uses, so a run it owns is not counted twice.
 *
 * A `stale` row (nothing written for ten minutes, no worker vouching for it)
 * does not hold the PC awake: it may be recoverable, but it is not working.
 */
export function buildCodevalancheRunningWorkPowerClaims(
  items: readonly Pick<CodevalancheRunningWorkItem, "runId" | "origin" | "liveness">[],
): CodevalancheDesktopPowerClaimInput[] {
  const claims: CodevalancheDesktopPowerClaimInput[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const runId = item.runId?.trim()
    if (!runId || item.liveness !== "live" || seen.has(runId)) continue
    seen.add(runId)
    claims.push({ kind: item.origin === "automation" ? "automation_run" : "agent_run", workId: runId })
  }
  return claims
}

/** A stable key for a claim set, so an unchanged list is not re-retained. */
export function codevalancheRunningWorkPowerClaimsKey(claims: readonly CodevalancheDesktopPowerClaimInput[]): string {
  return claims.map((claim) => `${claim.kind}:${claim.workId}`).sort().join("|")
}

/**
 * While a claim is held, the Running list is re-read at least this often even
 * with the window hidden (its own poll pauses then), so a run that ends while
 * Codevalanche is minimized lets the PC sleep again within a minute.
 */
export const CODEVALANCHE_RUNNING_WORK_POWER_REFRESH_MS = 60_000
