import { traceCodevalancheRun } from "./codevalancheDesktopRunTrace.ts"
import {
  resolveCodexAskForApprovalSettings,
  type CodexApprovalPolicyValue,
  type CodexApprovalSettingsOverride,
} from "../ai/codevalancheCodexBuiltInApprovalSettings.ts"
import { isRecord } from "../isRecord.ts"


export function assertActivePermissionProfile(response: unknown, expectedId: string): void {
  const active = isRecord(response) ? response.activePermissionProfile : null
  if (!isRecord(active) || active.id !== expectedId) {
    throw new Error("codex_cli_active_permission_profile_mismatch")
  }
}

export { resolveCodexAskForApprovalSettings, type CodexApprovalSettingsOverride }

/**
 * Q80 (lot D, D4): THE APPROVAL HALF OF "ASK FOR APPROVAL".
 *
 * A Codex built-in permission profile names the SANDBOX only. The approval
 * policy and the reviewer are separate app-server fields, and a thread started
 * without them takes them from the person's own Codex config. The owner's
 * config says `approval_policy = "never"`, so the row Codevalanche calls "Ask
 * for approval" (`:read-only`) ran read-only with approvals OFF: Codex told the
 * model "Approval policy is currently never. Do not provide the
 * `sandbox_permissions` for any reason", and the model could only refuse
 * (0.2.7820: "this workspace is currently read-only", 0 steps, no card; the
 * run's own `thread/settings` event reads `approvalPolicy: "never"`).
 *
 * The official Codex app sends the approval half WITH the profile: for its
 * read-only mode `{ permissions: ":read-only", approvalPolicy: "on-request",
 * approvalsReviewer: "user" }` (its bundle, 26.917.9434.0). That is the pair
 * returned here. `user` matters as much as `on-request`: a config that routes
 * approvals to Codex's automatic reviewer would otherwise answer them without
 * the person ever seeing a card.
 *
 * Lot E — E4 (D4-a/b): the other two built-in rows now send the Codex app's own
 * settings too (the same catalog): "Approve for me" (`:workspace`) is
 * `on-request` with the automatic reviewer — `auto_review`, the name the pinned
 * 0.156.1 records for the app's `guardian_subagent` (probe P-D4; the reviewer
 * is on by default in that build, so no feature switch is sent) — and "Full
 * access" (`:danger-full-access`) is `never` / `user`. Before, both ran with the
 * person's own config: on the reference system (`never`) "Approve for me" never
 * asked anything. Custom profiles keep the person's own settings (see
 * `resolveRestatedCodexApprovalSettings`). The table itself lives in
 * `codevalancheCodexBuiltInApprovalSettings.ts`, pure, so the composer reads the
 * same one when it names the mode Codex reports.
 */

/**
 * Codex echoes the approval settings a thread really runs with. When they
 * differ from what Ask for approval asked for (an administrator's
 * requirements, a future default), the run trace says so, by name only.
 *
 * It does not stop the run. The sandbox half is already enforced
 * (`assertActivePermissionProfile`), and a `:read-only` thread running under
 * other approval settings can do no more than it could before Q80 — at worst
 * refuse, as it did then; `turn/start` repeats the request anyway. A response
 * that names no settings (older builds, recorded fixtures) is not a mismatch.
 */
export function traceCodexApprovalSettingsMismatch(
  traceRunId: string,
  response: unknown,
  expected: CodexApprovalSettingsOverride,
): void {
  if (!isRecord(response)) return
  const actual = readCodexApprovalSettings(response)
  const policyDiffers = actual.approvalPolicy !== undefined
    && !sameCodexApprovalPolicy(actual.approvalPolicy, expected.approvalPolicy)
  const reviewerDiffers = actual.approvalsReviewer !== undefined
    && expected.approvalsReviewer !== undefined
    && actual.approvalsReviewer !== expected.approvalsReviewer
  if (!policyDiffers && !reviewerDiffers) return
  traceCodevalancheRun(traceRunId, "approval_settings.mismatch", describeCodexApprovalSettingsForTrace(actual))
}

/** The person's `developer_instructions`, when their config names any. */
export function readCodexConfigDeveloperInstructions(config: Readonly<Record<string, unknown>>): string | null {
  const value = config.developer_instructions
  return typeof value === "string" && value.trim() ? value : null
}

/**
 * F5: `model_auto_compact_token_limit`, when the config sets it for the whole
 * context (`model_auto_compact_token_limit_scope` absent or `total`, Codex's
 * default). Unset, Codex's own default applies, which no field of the 0.156.1
 * protocol reports; scoped to the body after the prefix, it is not a count of
 * the context. Both are null: the threshold is unknown, never estimated.
 */
export function readCodexConfigAutoCompactTokenLimit(config: Readonly<Record<string, unknown>>): number | null {
  const limit = config.model_auto_compact_token_limit
  const scope = config.model_auto_compact_token_limit_scope
  return Number.isSafeInteger(limit) && (limit as number) > 0 && (scope === undefined || scope === null || scope === "total")
    ? limit as number : null
}

/**
 * THE PERSON'S OWN SETTINGS, RESTATED — for a CUSTOM profile, the one kind of
 * row that names no approval settings of its own.
 *
 * Codex keeps a thread's approval policy and reviewer from turn to turn and
 * restores them on `thread/resume` (measured on the pinned 0.156.1: a thread
 * started with `on-request` and resumed with only `permissions: ":workspace"`
 * came back `on-request`, although the config said `never`). Every built-in
 * row writes its own settings into the thread (Q80; lot E, D4-a/b), so a custom
 * profile's turn later in the same conversation would inherit them.
 *
 * So on a resumed thread, the app-server's own merged config (the run's one
 * `config/read`, with the project as cwd so a project's `.codex/config.toml`
 * counts as it does for a new thread — see `readCodexPersonalConfig`) names the
 * settings to send again with the turn: each one the config names that differs
 * from what the thread came back with. A config that names none, or a read that
 * failed (`config: null`), leaves the thread exactly as Codex restored it.
 * Nothing from the config is logged but which settings were restated.
 */
export function resolveRestatedCodexApprovalSettings(input: {
  resumed: unknown
  /** The run's one config snapshot; null when it could not be read. */
  config: Readonly<Record<string, unknown>> | null
}): CodexApprovalSettingsOverride | null {
  if (!isRecord(input.resumed)) return null
  const current = readCodexApprovalSettings(input.resumed)
  const config = input.config
  if (!config) return null
  const approvalPolicy = normalizeCodexApprovalPolicyValue(config.approval_policy)
  const approvalsReviewer = normalizeCodexApprovalsReviewer(config.approvals_reviewer)
  const restated = {
    ...(approvalPolicy !== undefined && !sameCodexApprovalPolicy(approvalPolicy, current.approvalPolicy) ? { approvalPolicy } : {}),
    ...(approvalsReviewer !== undefined && approvalsReviewer !== current.approvalsReviewer ? { approvalsReviewer } : {}),
  }
  return Object.keys(restated).length > 0 ? restated : null
}

function readCodexApprovalSettings(response: Record<string, unknown>): CodexApprovalSettingsOverride {
  const approvalPolicy = normalizeCodexApprovalPolicyValue(response.approvalPolicy)
  const approvalsReviewer = normalizeCodexApprovalsReviewer(response.approvalsReviewer)
  return {
    ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
    ...(approvalsReviewer !== undefined ? { approvalsReviewer } : {}),
  }
}

function normalizeCodexApprovalPolicyValue(value: unknown): CodexApprovalPolicyValue | undefined {
  if (typeof value === "string") return /^[a-z][a-z-]{0,31}$/u.test(value) ? value : undefined
  return isRecord(value) && Object.keys(value).length === 1 && isRecord(value.granular) ? value : undefined
}

function normalizeCodexApprovalsReviewer(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z_]{0,31}$/u.test(value) ? value : undefined
}

function sameCodexApprovalPolicy(left: CodexApprovalPolicyValue | undefined, right: CodexApprovalPolicyValue | undefined): boolean {
  return stableCodexJson(left) === stableCodexJson(right)
}

function stableCodexJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableCodexJson).join(",")}]`
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableCodexJson(value[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "undefined"
}

/** Names only: a granular policy's switches are configuration, not a log line. */
export function describeCodexApprovalSettingsForTrace(settings: CodexApprovalSettingsOverride): Record<string, string | null> {
  return {
    approvalPolicy: settings.approvalPolicy === undefined
      ? null
      : typeof settings.approvalPolicy === "string" ? settings.approvalPolicy : "granular",
    approvalsReviewer: settings.approvalsReviewer ?? null,
  }
}
