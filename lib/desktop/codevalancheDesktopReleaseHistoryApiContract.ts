import type { CodevalancheDesktopReleaseHistoryEntry } from "./updates/codevalancheDesktopReleaseHistory.ts"
import type { CodevalancheDesktopUpdateCheckAuditEntry } from "./updates/codevalancheDesktopUpdateCheckAudit.ts"
export type { CodevalancheDesktopUpdateCheckAuditEntry }

export type CodevalancheDesktopReleaseHistoryApiResult = {
  readonly ok: boolean
  readonly statusCode: number
  readonly currentVersion: string
  /** `currentVersion` as About shows it: a test build reads 1.1.69.1. */
  readonly displayVersion?: string
  readonly entries: readonly CodevalancheDesktopReleaseHistoryEntry[]
  readonly error: "release_history_unavailable" | "release_history_invalid" | null
  readonly updateAudit?: readonly CodevalancheDesktopUpdateAuditEntry[]
  readonly updateAuditState?: "ready" | "unavailable" | "invalid"
  /**
   * Where the verified, retained chain starts and ends, whether native
   * retention pruned older entries, and how many presented entries the bounded
   * window left out. Present only when the chain verified.
   */
  readonly updateAuditRetention?: CodevalancheDesktopUpdateAuditRetention
  /**
   * The other half of the trail: what the app CHECKED, newest first. The
   * install audit answers "what did the installer do"; a session that never
   * reached an installer — a feed that answered 404 for the length of a
   * publish, D28 — leaves its evidence only here.
   */
  readonly updateChecks?: readonly CodevalancheDesktopUpdateCheckAuditEntry[]
  readonly updateChecksState?: "ready" | "unavailable" | "invalid"
}

export type CodevalancheDesktopUpdateAuditEntry = {
  readonly schema: "codevalanche-desktop-update-audit-v1"
  readonly sequence: number
  readonly previousHash: string | null
  readonly occurredAt: string
  readonly event: "installer_launch_authorized" | "installer_launch_refused" | "installer_launch_failed"
  readonly fromVersion: string
  readonly toVersion: string
  readonly rolloutStage: "canary" | "staged" | "general"
  readonly reason: string
  readonly installerPath: string
  readonly updaterVerification: Record<string, unknown> | null
  readonly hash: string
}

export type CodevalancheDesktopUpdateAuditRetention = {
  /** Sequence of the oldest retained, verified entry; null for an empty chain. */
  readonly firstSequence: number | null
  readonly lastSequence: number | null
  /** Older entries were removed by native retention, as vouched for by the anchor. */
  readonly pruned: boolean
  /** Presented entries left out of this response by the presentation limit. */
  readonly omittedEntries: number
  readonly presentationLimit: number
}
