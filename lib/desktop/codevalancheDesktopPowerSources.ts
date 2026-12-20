import type { CodevalancheDesktopPowerClaimInput } from "./codevalancheDesktopPowerActivity.ts"

/**
 * Renderer-side projections for the Windows idle-sleep request.
 *
 * These sources deliberately consume state that already belongs to the runtime
 * that executes the work. A scheduled automation definition, an open terminal,
 * and a model merely installed on disk are not work and therefore publish no
 * claim. `local_model_load` is intentionally unsupported: there is no
 * lightweight app-wide event for its managed-engine lifecycle, and polling the
 * heavy Local AI status route would not be an honest replacement for one.
 */

export type CodevalancheDesktopAutomationPowerSource = {
  readonly running: boolean
  readonly runningRunId: string | null
}

export function buildCodevalancheDesktopAutomationPowerClaims(
  items: readonly CodevalancheDesktopAutomationPowerSource[],
): readonly CodevalancheDesktopPowerClaimInput[] {
  const runIds = new Set<string>()
  for (const item of items) {
    const runId = item.runningRunId?.trim() || ""
    if (item.running === true && runId) runIds.add(runId)
  }
  return [...runIds].map((runId) => ({ kind: "automation_run", workId: `automation:${runId}` }))
}

/** Monotonic read fence for polling sources whose responses can arrive out of order. */
export function createCodevalancheDesktopPowerReadGeneration(): {
  issue: () => number
  isCurrent: (generation: number) => boolean
  invalidate: () => void
} {
  let current = 0
  return {
    issue: () => ++current,
    isCurrent: (generation) => generation === current,
    invalidate: () => { current += 1 },
  }
}

type CodevalancheDesktopPowerClaimPublisher = (claims: readonly CodevalancheDesktopPowerClaimInput[]) => void

/**
 * Multiple React surfaces share one renderer owner in Electron main. This
 * ref-counted collector means one source ending cannot replace another
 * source's claim with an empty list. The release callback is idempotent so an
 * error path plus React unmount cannot leak or underflow a claim.
 */
export function createCodevalancheDesktopPowerClaimPublisher(
  publish: CodevalancheDesktopPowerClaimPublisher,
): {
  retain: (claim: CodevalancheDesktopPowerClaimInput) => () => void
  snapshot: () => readonly CodevalancheDesktopPowerClaimInput[]
} {
  const retained = new Map<string, { claim: CodevalancheDesktopPowerClaimInput; count: number }>()

  const snapshot = () => [...retained.values()].map((entry) => entry.claim)
  const flush = () => publish(snapshot())
  const keyFor = (claim: CodevalancheDesktopPowerClaimInput) => `${claim.kind}\u0000${claim.workId.trim()}`

  return {
    snapshot,
    retain(claim) {
      const workId = claim.workId.trim()
      if (!workId) return () => {}
      const normalized = { kind: claim.kind, workId } as CodevalancheDesktopPowerClaimInput
      const key = keyFor(normalized)
      const current = retained.get(key)
      if (current) current.count += 1
      else retained.set(key, { claim: normalized, count: 1 })
      flush()

      let released = false
      return () => {
        if (released) return
        released = true
        const active = retained.get(key)
        if (!active) return
        if (active.count > 1) active.count -= 1
        else retained.delete(key)
        flush()
      }
    },
  }
}
