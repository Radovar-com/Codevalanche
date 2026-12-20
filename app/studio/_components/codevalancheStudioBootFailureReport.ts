import {
  submitCodevalancheFeedback,
  type CodevalancheFeedbackPlatform,
} from "../settings/_components/feedback/codevalancheFeedbackSubmit.ts"
import {
  markReportedCodevalancheDesktopUpdateBootFailure,
  parseCodevalancheDesktopUpdateBootFailure,
  readReportedCodevalancheDesktopUpdateBootFailure,
  type CodevalancheDesktopLastInstall,
} from "../../../lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice.ts"
import type { CodevalancheRenamedWebStorage } from "../../../lib/ui/codevalancheRenamedWebStorage.ts"

/**
 * W6 item 3: after the previous version was restored because the new one
 * failed to start twice, a crash report (version, stage, error) leaves the
 * device ONLY with the person's analytics consent ("Share usage analytics",
 * off by default; `readDesktopAnalyticsConsent`), at most once per install
 * attempt, through the existing feedback transport (the same endpoint, keys
 * and secret filter as Settings > Feedback). The full record stays local
 * either way: `<userData>\update-boot-failures.jsonl` (update_boot_health.rs).
 *
 * Transport rule (Settings > Feedback, CodevalancheProvideFeedbackPanel): a
 * Supabase account actor never falls back to the Legacy transport. Whether
 * the person is such an actor is not settled when the restored build first
 * mounts, so a build with account v2 on does not send this report over
 * Legacy at all (`legacyTransport: false` -> "account_transport"); the local
 * record stays.
 */
export const CODEVALANCHE_BOOT_FAILURE_REPORT_CATEGORY = "crash_report"

export type CodevalancheBootFailureReportOutcome =
  | "sent"
  | "not_a_boot_failure"
  | "no_consent"
  | "account_transport"
  | "already_reported"
  | "not_configured"
  | "failed"

function describeCodevalancheBootFailure(lastInstall: CodevalancheDesktopLastInstall): string | null {
  const failure = parseCodevalancheDesktopUpdateBootFailure(lastInstall.reason)
  if (!failure || lastInstall.outcome !== "rolled_back") return null
  return [
    "Automatic rollback after failed starts.",
    `Version: ${lastInstall.targetVersion}.`,
    `Restored: ${lastInstall.restoredVersion}.`,
    `Stage: ${failure.stage}.`,
    `Error: ${failure.error}.`,
  ].join(" ")
}

export async function reportCodevalancheBootFailureOnce(input: {
  readonly lastInstall: CodevalancheDesktopLastInstall | null
  readonly consent: boolean
  /** True only when the Legacy feedback transport is this build's transport (account v2 off). */
  readonly legacyTransport: boolean
  readonly origin: string | null | undefined
  readonly platform: CodevalancheFeedbackPlatform
  readonly storage?: CodevalancheRenamedWebStorage | null
  readonly fetchLike?: typeof fetch
}): Promise<CodevalancheBootFailureReportOutcome> {
  const lastInstall = input.lastInstall
  const description = lastInstall ? describeCodevalancheBootFailure(lastInstall) : null
  if (!lastInstall || !description) return "not_a_boot_failure"
  if (input.consent !== true) return "no_consent"
  if (input.legacyTransport !== true) return "account_transport"
  if (readReportedCodevalancheDesktopUpdateBootFailure(input.storage) === lastInstall.attemptId) return "already_reported"
  if (!input.origin) return "not_configured"
  try {
    await submitCodevalancheFeedback({
      origin: input.origin,
      description,
      category: CODEVALANCHE_BOOT_FAILURE_REPORT_CATEGORY,
      consent: true,
      platform: input.platform,
    }, input.fetchLike)
  } catch {
    return "failed"
  }
  markReportedCodevalancheDesktopUpdateBootFailure(lastInstall.attemptId, input.storage)
  return "sent"
}
