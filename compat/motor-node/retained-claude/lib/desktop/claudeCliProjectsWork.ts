import type { CodevalancheDesktopPeerHost } from "../../../../../lib/desktop/codevalancheDesktopPeerTools.ts"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"

/** Server-owned Projects graph retention; it never represents a native task. */
export type ClaudeCliProjectsWork = NonNullable<CodevalancheDesktopPeerHost["projectsWork"]>
type Diagnostic = (operation: "pending" | "subscribe" | "unsubscribe" | "changed") => void

function diagnose(report: Diagnostic, operation: Parameters<Diagnostic>[0]): void {
  try { report(operation) } catch {
    // Diagnostics cannot end native work or fail a completed turn.
    reportLegacyClaudeFailure("projects-work-diagnostic-callback")
  }
}

export function hasClaudeCliProjectsWork(work: ClaudeCliProjectsWork | undefined, report: Diagnostic): boolean {
  if (!work) return false
  try { return work.pending() } catch {
    diagnose(report, "pending")
    // A failed graph read does not prove quiescence. Keep the child until a later change or explicit retirement.
    return true
  }
}

/** One subscription per park. Adoption, retirement and exit all detach it through the parked reader. */
export function watchClaudeCliProjectsWork(work: ClaudeCliProjectsWork | undefined, changed: () => void, report: Diagnostic): () => void {
  if (!work) return () => {}
  let active = true
  let unsubscribe: (() => void) | undefined
  try {
    unsubscribe = work.subscribe(() => {
      if (!active) return
      try { changed() } catch { diagnose(report, "changed") }
    })
  } catch { diagnose(report, "subscribe") }
  return () => {
    active = false
    try { unsubscribe?.() } catch { diagnose(report, "unsubscribe") }
  }
}
