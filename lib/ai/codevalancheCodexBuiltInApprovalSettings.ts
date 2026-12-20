/** An app-server `AskForApproval`: a named policy, or `{ granular: {...} }`. */
export type CodexApprovalPolicyValue = string | Readonly<Record<string, unknown>>

export type CodexApprovalSettingsOverride = {
  readonly approvalPolicy?: CodexApprovalPolicyValue
  readonly approvalsReviewer?: string
}

/**
 * THE APPROVAL HALF OF EACH CODEX BUILT-IN ROW. Pure data, so the composer can
 * compare it with what Codex reports without loading the app-server process.
 *
 * Q80 (lot D, D4): a Codex built-in permission profile names the SANDBOX only.
 * The approval policy and the reviewer are separate app-server fields; the
 * official Codex app sends them WITH the profile (its bundle, 26.917.9434.0):
 * read-only mode `{ permissions: ":read-only", approvalPolicy: "on-request",
 * approvalsReviewer: "user" }`. Lot E — E4 (D4-a/b): "Approve for me"
 * (`:workspace`) is `on-request` with the automatic reviewer (`auto_review`, the
 * name the pinned 0.156.1 records for the app's `guardian_subagent`), and "Full
 * access" (`:danger-full-access`) is `never` / `user`. Custom profiles carry no
 * settings of their own (see `resolveRestatedCodexApprovalSettings`).
 *
 * Owner, 11 Oct 2026 (picker shows only the harness's own options): a row is
 * the harness's current mode only when Codex reports all three halves of it —
 * profile, approval policy, reviewer (`matchesCodexBuiltInApprovalSettings`).
 */
const CODEX_BUILT_IN_APPROVAL_SETTINGS: ReadonlyMap<string, CodexApprovalSettingsOverride> = new Map<string, CodexApprovalSettingsOverride>([
  [":read-only", Object.freeze({ approvalPolicy: "on-request", approvalsReviewer: "user" })],
  [":workspace", Object.freeze({ approvalPolicy: "on-request", approvalsReviewer: "auto_review" })],
  [":danger-full-access", Object.freeze({ approvalPolicy: "never", approvalsReviewer: "user" })],
])

export function resolveCodexAskForApprovalSettings(profileId: string): CodexApprovalSettingsOverride | null {
  return CODEX_BUILT_IN_APPROVAL_SETTINGS.get(profileId) ?? null
}

/**
 * Whether Codex running `profileId` with these approval settings is the row of
 * that id. A custom profile names no settings, so its id is the whole row; a
 * built-in matches only with its own policy and reviewer.
 */
export function matchesCodexBuiltInApprovalSettings(input: {
  readonly profileId: string
  readonly approvalPolicy: string | null | undefined
  readonly approvalsReviewer: string | null | undefined
}): boolean {
  const settings = resolveCodexAskForApprovalSettings(input.profileId)
  if (!settings) return true
  return settings.approvalPolicy === input.approvalPolicy && settings.approvalsReviewer === input.approvalsReviewer
}
