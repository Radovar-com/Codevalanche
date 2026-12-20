import { readCodevalancheNativePermissionLaunchValue } from "../ai/codevalancheNativePermission.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

/**
 * THE MODE THE HARNESS ITSELF RUNS UNDER (owner, 11 Oct 2026).
 *
 * The permission picker lists only the harness's own modes. When nothing was
 * picked in Codevalanche, a run carries no permission of ours and the harness
 * applies its own setting; the picker then shows THAT mode, as the harness
 * reports it. It never guesses one.
 *
 * Only a run launched WITHOUT a Codevalanche mode reports: its mode is the
 * harness's own setting. A run launched with a mode reports nothing, since it
 * would only echo that mode back.
 *
 * - Claude Code reports permissionMode in system/init and current_permission_mode in initialize.
 * - Codex: the `thread/start` / `thread/resume` answer's
 *   `activePermissionProfile.id`, with the approval policy and reviewer the same
 *   answer names (a built-in row is all three; see
 *   `codevalancheCodexBuiltInApprovalSettings.ts`). Absent when the person's
 *   Codex config names no profile (a legacy `sandbox_mode`; measured on the
 *   pinned 0.156.1), and then nothing is reported. Before any run, `config/read`
 *   names what the config sets (`readCodexConfiguredPermissionMode`).
 * - ZCode: the session snapshot's `session.mode` (`session/create` /
 *   `session/read`). ZCode has no read before a session exists.
 * - Gemini CLI: before any run, its own settings' `general.defaultApprovalMode`
 *   resolved the way the CLI resolves it
 *   (`readCodevalancheDesktopGeminiCliApprovalSettings`). Its stream-json
 *   `init` names no mode, so a run reports nothing.
 *
 * One line on the run's stdout, like the other harness envelopes; the latest
 * one of the run wins.
 */
export const CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT = "codevalanche.harness_permission_mode.v1"

export type CodevalancheHarnessPermissionModeReport = {
  readonly harnessId: "claude-code" | "codex" | "zcode" | "gemini-cli"
  /** The mode exactly as the harness spelled it (`acceptEdits`, `default`, `:workspace`, `build`, …). */
  readonly modeId: string
  /** Codex only: the approval policy the harness runs with (`on-request`, …; a granular one reads `granular`). */
  readonly approvalPolicy?: string
  /** Codex only: who answers its approvals (`user`, `auto_review`). */
  readonly approvalsReviewer?: string
  /** Codex only: `modeId` is the config's legacy `sandbox_mode`, not a permission profile. */
  readonly legacySandbox?: true
}

/**
 * Whether a run launched with this native mode value reports its harness's own
 * mode: `undefined` (a caller that does not report) never does; no value or
 * the internal "nothing picked" selection does.
 */
export function reportsCodevalancheHarnessPermissionMode(launchValue: string | null | undefined): boolean {
  return launchValue !== undefined && readCodevalancheNativePermissionLaunchValue(launchValue) === null
}

/** A bounded identifier in the harness's own spelling; Codex built-ins start with ":". */
export function isCodevalancheHarnessReportedPermissionModeId(value: unknown): value is string {
  return typeof value === "string" && /^:?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(value)
}

function isApprovalName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z_-]{0,31}$/u.test(value)
}

/** Only the well-formed fields of a report; null when its mode is not one. */
export function normalizeCodevalancheHarnessPermissionModeReport(value: unknown): CodevalancheHarnessPermissionModeReport | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.harnessId !== "claude-code" && record.harnessId !== "codex" && record.harnessId !== "zcode"
    && record.harnessId !== "gemini-cli") return null
  if (!isCodevalancheHarnessReportedPermissionModeId(record.modeId)) return null
  const codex = record.harnessId === "codex"
  return {
    harnessId: record.harnessId,
    modeId: record.modeId,
    ...(codex && isApprovalName(record.approvalPolicy) ? { approvalPolicy: record.approvalPolicy } : {}),
    ...(codex && isApprovalName(record.approvalsReviewer) ? { approvalsReviewer: record.approvalsReviewer } : {}),
    ...(codex && record.legacySandbox === true ? { legacySandbox: true as const } : {}),
  }
}

export function buildCodevalancheHarnessPermissionModeEnvelope(report: CodevalancheHarnessPermissionModeReport): string | null {
  const normalized = normalizeCodevalancheHarnessPermissionModeReport(report)
  if (!normalized) return null
  return `${JSON.stringify({ format: CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT, ...normalized })}\n`
}

export function readCodevalancheHarnessPermissionModeEnvelope(line: string): CodevalancheHarnessPermissionModeReport | null {
  if (!line.includes(CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT)) return null
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return null }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  if ((parsed as Record<string, unknown>).format !== CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT) return null
  return normalizeCodevalancheHarnessPermissionModeReport(parsed)
}

/** The run's latest report, from its own stdout events. */
export function findLatestCodevalancheHarnessPermissionModeReport(
  events: readonly CodevalancheAgentEvent[],
): CodevalancheHarnessPermissionModeReport | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.kind !== "tool.stdout") continue
    const chunk = (event.payload as { chunk?: unknown } | null)?.chunk
    const report = typeof chunk === "string" ? readCodevalancheHarnessPermissionModeEnvelope(chunk) : null
    if (report) return report
  }
  return null
}

/** Codex: the profile its thread answer says is active, if it names one. */
export function readCodexActivePermissionProfileId(response: unknown): string | null {
  const active = typeof response === "object" && response !== null
    ? (response as { activePermissionProfile?: unknown }).activePermissionProfile
    : null
  const id = typeof active === "object" && active !== null ? (active as { id?: unknown }).id : null
  return isCodevalancheHarnessReportedPermissionModeId(id) ? id : null
}

/** What Codex 0.156.1 runs with when its config leaves these unset (measured; see below). */
const CODEX_UNSET_APPROVAL_POLICY = "on-request"
const CODEX_UNSET_APPROVALS_REVIEWER = "user"

/** A Codex approval policy by name only: a granular policy's switches are configuration. */
function readCodexApprovalPolicyName(value: unknown): string | undefined {
  if (isApprovalName(value)) return value
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === 1 && "granular" in value ? "granular" : undefined
}

/** Codex: its thread answer, as the mode it runs under (profile + approval policy + reviewer). */
export function readCodexThreadPermissionModeReport(response: unknown): CodevalancheHarnessPermissionModeReport | null {
  const profileId = readCodexActivePermissionProfileId(response)
  if (!profileId) return null
  const record = response as Record<string, unknown>
  const approvalPolicy = readCodexApprovalPolicyName(record.approvalPolicy)
  const approvalsReviewer = isApprovalName(record.approvalsReviewer) ? record.approvalsReviewer : undefined
  return {
    harnessId: "codex",
    modeId: profileId,
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(approvalsReviewer ? { approvalsReviewer } : {}),
  }
}

/**
 * Codex before any run: what its own merged config (`config/read`, the project
 * as cwd) sets. `default_permissions` names the profile a thread starts on; a
 * legacy `sandbox_mode` names no profile (Codex's thread answer then has
 * `activePermissionProfile: null`, measured on the pinned 0.156.1), so it is
 * reported as what it is. A config that sets neither says nothing: Codex's own
 * built-in default is known only from its thread answer.
 *
 * A profile whose config leaves the approval policy or reviewer unset runs with
 * Codex's own `on-request` / `user` (measured on the pinned 0.156.1 for each of
 * `:read-only`, `:workspace` and `:danger-full-access` set alone: its thread
 * answer named exactly those), so that is what is reported for it.
 */
export function readCodexConfiguredPermissionMode(config: unknown): CodevalancheHarnessPermissionModeReport | null {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null
  const record = config as Record<string, unknown>
  const approvalPolicy = readCodexApprovalPolicyName(record.approval_policy)
  const approvalsReviewer = isApprovalName(record.approvals_reviewer) ? record.approvals_reviewer : undefined
  const approvals = {
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(approvalsReviewer ? { approvalsReviewer } : {}),
  }
  if (isCodevalancheHarnessReportedPermissionModeId(record.default_permissions)) {
    return {
      harnessId: "codex",
      modeId: record.default_permissions,
      approvalPolicy: approvalPolicy ?? CODEX_UNSET_APPROVAL_POLICY,
      approvalsReviewer: approvalsReviewer ?? CODEX_UNSET_APPROVALS_REVIEWER,
    }
  }
  if (isCodevalancheHarnessReportedPermissionModeId(record.sandbox_mode)) {
    return { harnessId: "codex", modeId: record.sandbox_mode, ...approvals, legacySandbox: true }
  }
  return null
}

/** Claude Code before any run: its `initialize` answer's `current_permission_mode` (2.1.296). */
export function readClaudeInitializePermissionMode(initializeResponse: unknown): CodevalancheHarnessPermissionModeReport | null {
  if (typeof initializeResponse !== "object" || initializeResponse === null || Array.isArray(initializeResponse)) return null
  const mode = (initializeResponse as Record<string, unknown>).current_permission_mode
  return isCodevalancheHarnessReportedPermissionModeId(mode) ? { harnessId: "claude-code", modeId: mode } : null
}
