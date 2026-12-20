import { matchesCodexBuiltInApprovalSettings } from "../ai/codevalancheCodexBuiltInApprovalSettings.ts"
import {
  normalizeCodevalancheHarnessPermissionModeReport,
  type CodevalancheHarnessPermissionModeReport,
} from "./codevalancheHarnessPermissionModeReport.ts"

/**
 * The menu row that IS the mode the harness reports it starts in, or null.
 *   - Claude Code: the mode by name; it reports its "Manual" mode as `default`
 *     (`th("manual") === "default"` in 2.1.296), which `--help` lists as
 *     `manual`.
 *   - Codex: a built-in row is a profile AND its approval policy AND reviewer
 *     (`codevalancheCodexBuiltInApprovalSettings.ts`); only all three together
 *     are that row. A legacy `sandbox_mode` is no profile, so no row.
 *   - ZCode and Gemini CLI: the mode by name.
 *
 * Owner, 11 Oct 2026: one rule for the desktop picker's checked row and the
 * permissions route's `profileId` (the paired phone's), so both check the same
 * row for the same report. Pure and locale-free.
 */
export function resolveCodevalancheHarnessPermissionModeRowId(input: {
  readonly harnessId: string | null | undefined
  readonly harnessMode: CodevalancheHarnessPermissionModeReport | null | undefined
  readonly listedModeIds: readonly string[]
}): string | null {
  const mode = normalizeCodevalancheHarnessPermissionModeReport(input.harnessMode)
  if (!mode || mode.harnessId !== input.harnessId) return null
  if (mode.harnessId === "claude-code") {
    if (input.listedModeIds.includes(mode.modeId)) return mode.modeId
    return mode.modeId === "default" && input.listedModeIds.includes("manual") ? "manual" : null
  }
  if (!input.listedModeIds.includes(mode.modeId)) return null
  if (mode.harnessId === "codex") {
    if (mode.legacySandbox) return null
    return matchesCodexBuiltInApprovalSettings({
      profileId: mode.modeId,
      approvalPolicy: mode.approvalPolicy,
      approvalsReviewer: mode.approvalsReviewer,
    }) ? mode.modeId : null
  }
  return mode.modeId
}
