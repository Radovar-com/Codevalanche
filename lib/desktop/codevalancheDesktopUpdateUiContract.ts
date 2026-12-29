import { isRecord } from "../isRecord.ts"
import type { ActionResult as ProgressAction, ProgressReply } from "../generated/contracts/update-progress.ts"
import { formatCodevalancheBytes as formatSharedBytes } from "../localization/codevalancheDisplayFormat.ts"
import { translateCodevalancheStudio as studioT } from "../localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "../localization/codevalancheStudioLocaleKeys.ts"
import { applicationErrorResponse, presentApplicationError, type ApplicationErrorInfo } from "../errors/applicationError.ts"
import { toCodevalancheDesktopUpdateError } from "./codevalancheDesktopUpdateErrors.ts"
import { markUpdateObservation } from "./notifications/updateObservationValidity.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"
/** Renderer-safe state, route transport, and presentation for Rust-owned updates. */

export type CodevalancheDesktopUpdateStatus =
  | "idle" | "checking" | "up-to-date" | "available" | "downloading"
  | "paused" | "verifying" | "downloaded" | "ready_to_install" | "installing" | "failed"
  | "recovery-required"

/**
 * W3-F1: the TERMINAL staging status, and the one name the rest of the product
 * already uses for it.
 *
 * The durable audit record this state machine writes beside the installer says
 * `"phase": "ready_to_install"` (`codevalancheDesktopUpdateService.ts`,
 * `writeReadyMetadata`), while the HTTP state published the word
 * `downloaded`. A client polling the API for the state the audit record, the
 * acceptance case and the product's own vocabulary all name never observed it:
 * the wave-3 acceptance poll ran its full 604 s budget against a staging that
 * had been finished since 18.4 s.
 *
 * The wire now says `ready_to_install`. `downloaded` is KEPT as an accepted
 * legacy spelling everywhere a status is READ — persisted state, an older
 * shell, the narrower host-contract projection — and every reader treats the
 * two identically through `isCodevalancheDesktopUpdateReadyToInstall`.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS = "ready_to_install" as const

/**
 * The legacy spelling of the same terminal state. Still accepted from an older
 * shell and from older persisted state; never emitted by this build.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_LEGACY_READY_STATUS = "downloaded" as const

/** True for BOTH spellings of "the installer is staged, verified and ready". */
export function isCodevalancheDesktopUpdateReadyToInstall(
  status: string | null | undefined,
): boolean {
  return status === CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS
    || status === CODEVALANCHE_DESKTOP_UPDATE_LEGACY_READY_STATUS
}

/**
 * The version as a person reads it. A dev artifact version carries a build
 * stamp AND a 12-hex commit suffix (`0.2.0-dev.20260902-065550-e7d33d5f8e5e`);
 * the suffix is for the release page, not for a 260px sidebar notice.
 */
export function shortCodevalancheDesktopVersion(version: string | null | undefined): string {
  const value = String(version || "").trim()
  return value.replace(/-[0-9a-f]{12}$/u, "")
}

export type CodevalancheDesktopUpdateState = {
  readonly status: CodevalancheDesktopUpdateStatus
  readonly currentVersion: string
  readonly latestVersion: string
  readonly bytesDownloaded: number
  readonly totalBytes: number | null
  readonly resumed: boolean
  readonly failureCode: string
  readonly enabled: boolean
  readonly fromVersion?: string
  readonly rolloutStage?: "canary" | "staged" | "general"
  /** The running version is below the signed feed's minimumVersion. Absent otherwise. */
  readonly updateRequired?: true
  /** "paused" although nobody paused it: the app closed or the connection dropped. */
  readonly downloadInterrupted?: true
  /** The person cancelled this version: only they download it again. */
  readonly downloadCancelled?: true
  /**
   * Wave 6 item 4: absent = a ready update installs when the app is closed.
   * "when-idle" only while a verified feed switched that off remotely.
   */
  readonly restartPolicy?: "when-idle"
}

/** Wave 6 item 4: a ready update waits for the person to close the app. */
export function isCodevalancheDesktopUpdateInstalledOnClose(state: Pick<CodevalancheDesktopUpdateState, "restartPolicy">): boolean {
  return state.restartPolicy !== "when-idle"
}

export type CodevalancheDesktopUpdateCommand =
  | "check" | "download" | "pause" | "resume" | "cancel" | "recover" | "clear"

export type CodevalancheDesktopUpdateCommandResult = ProgressAction & {
  readonly errorInfo?: ApplicationErrorInfo
  readonly state: CodevalancheDesktopUpdateState
}

export const CODEVALANCHE_DESKTOP_UPDATE_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/update/download")

export const EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE: CodevalancheDesktopUpdateState = {
  status: "idle", currentVersion: "", latestVersion: "", bytesDownloaded: 0,
  totalBytes: null, resumed: false, failureCode: "", enabled: false,
  fromVersion: "", rolloutStage: "general",
}

export function isCodevalancheDesktopUpdateSurfaceAvailable(
  globalLike: { codevalancheDesktop?: unknown } = globalThis as { codevalancheDesktop?: unknown },
): boolean {
  return Boolean(globalLike.codevalancheDesktop) && typeof globalLike.codevalancheDesktop === "object"
}

export function normalizeCodevalancheDesktopUpdateState(value: unknown): CodevalancheDesktopUpdateState {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>
  const status = typeof raw.status === "string" ? raw.status : "idle"
  const statuses: readonly CodevalancheDesktopUpdateStatus[] = [
    "idle", "checking", "up-to-date", "available", "downloading", "paused",
    "verifying", "downloaded", "ready_to_install", "installing", "failed",
    "recovery-required",
  ]
  return {
    status: statuses.includes(status as CodevalancheDesktopUpdateStatus)
      ? status as CodevalancheDesktopUpdateStatus : "idle",
    currentVersion: typeof raw.currentVersion === "string" ? raw.currentVersion : "",
    latestVersion: typeof raw.latestVersion === "string" ? raw.latestVersion : "",
    bytesDownloaded: typeof raw.bytesDownloaded === "number" && Number.isFinite(raw.bytesDownloaded) && raw.bytesDownloaded >= 0
      ? raw.bytesDownloaded : 0,
    totalBytes: typeof raw.totalBytes === "number" && Number.isFinite(raw.totalBytes) && raw.totalBytes > 0
      ? raw.totalBytes : null,
    resumed: raw.resumed === true,
    failureCode: typeof raw.failureCode === "string" ? raw.failureCode : "",
    enabled: raw.enabled === true,
    fromVersion: typeof raw.fromVersion === "string" ? raw.fromVersion : "",
    rolloutStage: ["canary", "staged", "general"].includes(String(raw.rolloutStage))
      ? raw.rolloutStage as CodevalancheDesktopUpdateState["rolloutStage"] : "general",
    ...(raw.updateRequired === true ? { updateRequired: true as const } : {}),
    ...(raw.downloadInterrupted === true ? { downloadInterrupted: true as const } : {}),
    ...(raw.downloadCancelled === true ? { downloadCancelled: true as const } : {}),
    ...(raw.restartPolicy === "when-idle" ? { restartPolicy: "when-idle" as const } : {}),
  }
}

export function isCodevalancheDesktopUpdateStateActive(state: CodevalancheDesktopUpdateState): boolean {
  return ["checking", "downloading", "verifying"].includes(state.status)
}

type UnreadProgress<T> = { readonly [Key in keyof T]?: unknown }

// The members stay unknown for the normalizer. A body that is not an object is a failed reply.
function progressRecord(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : { error: "update_bridge_failed" }
}

export async function readCodevalancheDesktopUpdateState(
  fetchImpl: typeof fetch = fetch,
): Promise<CodevalancheDesktopUpdateState> {
  try {
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_UPDATE_ENDPOINT, { cache: "no-store" })
    const body: UnreadProgress<ProgressReply> = progressRecord(await response.json())
    const state = normalizeCodevalancheDesktopUpdateState(body.state)
    const raw = body.state as { status?: unknown; currentVersion?: unknown } | null
    return markUpdateObservation(state, response.ok && body.ok === true && raw !== null
      && typeof raw?.currentVersion === 'string' && raw.status === state.status)
  } catch {
    return markUpdateObservation({ ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE }, false)
  }
}

/** `automatic`: nobody pressed anything, so the update engine refuses what the person paused or cancelled meanwhile. */
export async function sendCodevalancheDesktopUpdateCommand(
  action: CodevalancheDesktopUpdateCommand,
  fetchImpl: typeof fetch = fetch,
  automatic = false,
): Promise<CodevalancheDesktopUpdateCommandResult> {
  try {
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_UPDATE_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(automatic ? { action, automatic } : { action }),
    })
    const body: UnreadProgress<ProgressAction & Pick<ProgressReply, "state">> = progressRecord(await response.json())
    const result = body.ok === true
      ? { ok: true, ...(typeof body.error === "string" ? { error: body.error } : {}) }
      : applicationErrorResponse(toCodevalancheDesktopUpdateError(body.error))
    return { ...result, state: normalizeCodevalancheDesktopUpdateState(body.state) }
  } catch {
    return { ...applicationErrorResponse(toCodevalancheDesktopUpdateError("update_bridge_failed")), state: { ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE } }
  }
}

export type CodevalancheDesktopUpdateTransferAction =
  | "check" | "download" | "resume" | "retry" | "clear" | "install-restart"
  | "open-installer" | "none"
export type CodevalancheDesktopUpdateTransferSecondaryAction = "pause" | "cancel" | "open-installer"
export type CodevalancheDesktopUpdateTransferView = {
  readonly statusLabel: string; readonly detail: string
  readonly tone: "neutral" | "info" | "success" | "danger"
  readonly primaryAction: CodevalancheDesktopUpdateTransferAction
  readonly primaryActionLabel: string; readonly primaryActionBusy: boolean
  readonly secondaryActions: readonly CodevalancheDesktopUpdateTransferSecondaryAction[]
  readonly showProgress: boolean; readonly percentKnown: boolean; readonly percent: number
  readonly progressLabel: string; readonly resumedNotice: string; readonly errorDetail: string
  readonly rolloutLabel: string; readonly rollbackGuidance: string
  /**
   * F1(c): the support line under a failure ("Error code: …"), or "". The raw
   * code lives only here; `detail` and `errorDetail` are always a sentence.
   */
  readonly failureCodeLine: string
}

/**
 * Every code a CHECK can fail with (`check()` in codevalancheDesktopUpdateService.ts:
 * a `CodevalancheDesktopUpdateFeedError` from the feed source, or
 * `update_check_failed` for anything else). Such a failure downloaded nothing;
 * the way out of it is another check, never "Try again" on a download.
 */
const CHECK_FAILURE_CODES: ReadonlySet<string> = new Set([
  "update_check_failed",
  "update_artifact_url_invalid",
  "update_channel_mismatch",
  "update_current_version_unknown",
  "update_delivery_not_configured",
  "update_publisher_pins_invalid",
  "update_publisher_pins_required",
  "update_rollout_not_eligible",
  "update_signer_identity_mismatch",
  "update_signer_identity_required",
  "update_feed_trust_not_configured",
  "update_feed_unsigned",
  "update_feed_signature_invalid",
  "update_halted_by_publisher",
])

/**
 * Live register #84: what each failure code says, as Studio keys looked up when
 * the view is built, so the notice and Settings › Updates speak the person's
 * language instead of always English.
 *
 * F1(c) (12 Oct 2026): it named 12 codes, so every other one - the most common,
 * `update_check_failed`, among them - was shown raw inside the sentence. It now
 * names every code the update service can publish (a test reads the service and
 * the feed source and fails on a new one); an unknown code reads as a plain
 * sentence and keeps the code for the support line only.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_FAILURE_DETAIL_KEY: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  update_checksum_mismatch: "studio.update.failure.checksumMismatch",
  update_staging_artifact_corrupt: "studio.update.failure.stagingCorrupt",
  update_integrity_contract_missing: "studio.update.failure.noChecksum",
  update_transport_failed: "studio.update.failure.transport",
  update_download_already_running: "studio.update.failure.alreadyRunning",
  update_delivery_not_configured: "studio.update.failure.notConfigured",
  update_staging_requires_clear: "studio.update.failure.requiresClear",
  update_feed_unreachable: "studio.update.failure.feedUnreachable",
  // Not a failure: the feed answered 404 because nothing is published yet.
  update_feed_not_published: "studio.update.failure.feedNotPublished",
  update_feed_invalid: "studio.update.failure.feedInvalid",
  update_feed_not_ready: "studio.update.failure.feedNotReady",
  update_feed_too_large: "studio.update.failure.feedTooLarge",
  update_clear_failed: "studio.update.failure.clearFailed",
  // A check that failed for a reason the feed source does not name.
  update_check_failed: "studio.update.failure.checkFailed",
  // This copy cannot prove who publishes its updates, or which version it is.
  update_current_version_unknown: "studio.update.failure.cannotVerify",
  update_publisher_pins_required: "studio.update.failure.cannotVerify",
  update_publisher_pins_invalid: "studio.update.failure.cannotVerify",
  update_signer_identity_required: "studio.update.failure.cannotVerify",
  update_signer_pins_invalid: "studio.update.failure.cannotVerify",
  update_signer_identity_mismatch: "studio.update.failure.signerMismatch",
  // S2-UPDATE: the feed itself is not signed by a key this copy trusts.
  update_feed_trust_not_configured: "studio.update.failure.cannotVerify",
  update_feed_unsigned: "studio.update.failure.signerMismatch",
  update_feed_signature_invalid: "studio.update.failure.signerMismatch",
  // The release exists but is not meant for this copy (yet).
  update_channel_mismatch: "studio.update.failure.notOffered",
  update_rollout_not_eligible: "studio.update.failure.notOffered",
  // The publisher paused this release (signed kill switch).
  update_halted_by_publisher: "studio.update.failure.notOffered",
  // The feed described the release in a shape that cannot be downloaded safely.
  update_artifact_url_invalid: "studio.update.failure.feedInvalid",
  update_version_invalid: "studio.update.failure.feedInvalid",
  update_channel_invalid: "studio.update.failure.feedInvalid",
  update_commit_invalid: "studio.update.failure.feedInvalid",
  update_file_name_invalid: "studio.update.failure.feedInvalid",
  update_expected_total_invalid: "studio.update.failure.feedInvalid",
  // The download server answered with bytes that do not fit this release.
  update_total_mismatch: "studio.update.failure.downloadRejected",
  update_content_range_invalid: "studio.update.failure.downloadRejected",
  update_range_not_satisfiable: "studio.update.failure.downloadRejected",
  // The verified installer could not be put in place for installing.
  update_installer_promotion_failed: "studio.update.failure.stagingSaveFailed",
  update_metadata_persist_failed: "studio.update.failure.stagingSaveFailed",
  update_halt_persistence_failed: "studio.update.failure.stagingSaveFailed",
}

const ROLLOUT_LABEL_KEY: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  canary: "studio.update.rollout.canary",
  staged: "studio.update.rollout.staged",
  general: "studio.update.rollout.general",
}

/** A "failed" state that never had a candidate to download: the check itself failed. */
export function isCodevalancheDesktopUpdateCheckFailure(state: Pick<CodevalancheDesktopUpdateState, "failureCode" | "bytesDownloaded">): boolean {
  return state.bytesDownloaded === 0
    && state.failureCode !== "update_feed_not_published"
    && (state.failureCode.startsWith("update_feed_") || CHECK_FAILURE_CODES.has(state.failureCode))
}

/**
 * Whether the sidebar notice is on screen at all, and whether this state can be
 * deferred with "Later".
 *
 * It lives here rather than inside the component because "the notice clears
 * itself once a later check succeeds" (D28) is a rule, not a rendering detail:
 * a state the notice hides has to be provable without a DOM.
 */
/**
 * ui-1141 (9 Nov 2026): "Update check failed - The update feed could not be
 * reached" greeted Maintainer at startup. A check that fails is retried quietly on
 * the lifecycle's backoff (15 s, 30 s, 1 min, 2 min); it is never the sidebar
 * notice, and Settings > Updates says it only once every fast retry failed
 * too (the 5th failed check in a row, about 4 minutes on), or at once when the
 * person pressed Check there themselves.
 */
export const CODEVALANCHE_DESKTOP_UPDATE_CHECK_FAILURE_SURFACE_STREAK = 5
let updateCheckFailureStreak = 0
/** The lifecycle's count of failed checks in a row (0 after any success). */
export function noteCodevalancheDesktopUpdateCheckFailureStreak(streak: number): void { updateCheckFailureStreak = Math.max(0, streak) }
export function readCodevalancheDesktopUpdateCheckFailureStreak(): number { return updateCheckFailureStreak }
/** What Settings shows: a failed check is idle until it is surfaced (see above). */
export function presentCodevalancheDesktopUpdateCheckQuietly(state: CodevalancheDesktopUpdateState, input: { streak: number; askedByPerson: boolean }): CodevalancheDesktopUpdateState {
  if (state.status !== "failed" || !isCodevalancheDesktopUpdateCheckFailure(state)) return state
  if (input.askedByPerson || input.streak >= CODEVALANCHE_DESKTOP_UPDATE_CHECK_FAILURE_SURFACE_STREAK) return state
  return { ...state, status: "idle", failureCode: "" }
}

export function buildCodevalancheDesktopUpdateNoticeVisibility(input: {
  readonly state: CodevalancheDesktopUpdateState
  readonly busy: boolean
  readonly deferredVersion: string
}): { readonly visible: boolean; readonly canDefer: boolean } {
  const status = input.state.status
  const canDefer = (status === "available" || status === "failed" || isCodevalancheDesktopUpdateReadyToInstall(status)) && Boolean(input.state.latestVersion)
  // A failed CHECK never takes the sidebar (see presentCodevalancheDesktopUpdateCheckQuietly).
  const quietCheck = status === "failed" && isCodevalancheDesktopUpdateCheckFailure(input.state)
  const shouldShow = input.busy || (status !== "idle" && status !== "up-to-date" && !quietCheck)
  const visible = shouldShow && !(canDefer && input.deferredVersion === input.state.latestVersion)
  return { visible, canDefer }
}

export function buildCodevalancheDesktopUpdateTransferView(
  state: CodevalancheDesktopUpdateState,
  options: {
    /**
     * Owner, 10 Oct 2026: automatic updates are on, so a ready update installs
     * when the person quits. The notice says so and stays quiet; "Restart to
     * update" remains for anyone who wants it now.
     */
    readonly installsOnQuit?: boolean
  } = {},
): CodevalancheDesktopUpdateTransferView {
  const percentKnown = state.totalBytes !== null && state.totalBytes > 0
  const percent = percentKnown ? Math.max(0, Math.min(100, Math.round((state.bytesDownloaded / state.totalBytes!) * 100))) : 0
  const progressLabel = state.bytesDownloaded > 0 || percentKnown
    ? percentKnown ? studioT("studio.update.progressOf", { downloaded: formatCodevalancheUpdateBytes(state.bytesDownloaded), total: formatCodevalancheUpdateBytes(state.totalBytes!) })
      : formatCodevalancheUpdateBytes(state.bytesDownloaded) : ""
  const base = {
    percentKnown, percent, progressLabel,
    resumedNotice: state.resumed ? studioT("studio.update.resumedNotice") : "",
    errorDetail: "",
    rolloutLabel: state.latestVersion && state.fromVersion
      ? studioT(ROLLOUT_LABEL_KEY[state.rolloutStage || "general"] ?? "studio.update.rollout.general", { from: shortCodevalancheDesktopVersion(state.fromVersion), to: shortCodevalancheDesktopVersion(state.latestVersion) }) : "",
    rollbackGuidance: "",
    failureCodeLine: "",
  }
  const failureKey = Object.prototype.hasOwnProperty.call(CODEVALANCHE_DESKTOP_UPDATE_FAILURE_DETAIL_KEY, state.failureCode)
    ? CODEVALANCHE_DESKTOP_UPDATE_FAILURE_DETAIL_KEY[state.failureCode] : undefined
  // The sentence never carries the code; the support line does (F1(c)).
  const failure = presentApplicationError(
    applicationErrorResponse(toCodevalancheDesktopUpdateError(state.failureCode)).errorInfo,
    () => failureKey ? studioT(failureKey) : studioT("studio.update.failed"),
  )
  const failureCodeLine = /^update_[a-z0-9_]{1,96}$/u.test(state.failureCode)
    ? studioT("studio.update.failure.code", { code: state.failureCode }) : ""
  switch (state.status) {
    case "checking": return { ...base, statusLabel: studioT("studio.update.checking.status"), detail: state.currentVersion ? studioT("studio.update.checking.onVersion", { version: state.currentVersion }) : studioT("studio.update.checking.onThisBuild"), tone: "info", primaryAction: "check", primaryActionLabel: studioT("studio.update.checking.action"), primaryActionBusy: true, secondaryActions: [], showProgress: false }
    // Wave 6 item 4: below the signed minimumVersion the update is required,
    // and the notice says so in plain words instead of an ordinary offer.
    case "available": return { ...base, statusLabel: state.updateRequired ? studioT("studio.update.required.status", { version: shortCodevalancheDesktopVersion(state.latestVersion) }) : studioT("studio.update.available.status", { version: shortCodevalancheDesktopVersion(state.latestVersion) }), detail: state.updateRequired ? studioT("studio.update.required.detail") : studioT("studio.update.available.detail"), tone: "info", primaryAction: "download", primaryActionLabel: studioT("studio.update.available.action"), primaryActionBusy: false, secondaryActions: [], showProgress: false }
    case "downloading": return { ...base, statusLabel: studioT("studio.update.downloading.status", { version: shortCodevalancheDesktopVersion(state.latestVersion) }), detail: percentKnown ? "" : studioT("studio.update.downloading.sizeUnknown", { progress: progressLabel }), tone: "info", primaryAction: "none", primaryActionLabel: studioT("studio.update.downloading.action"), primaryActionBusy: true, secondaryActions: ["pause", "cancel"], showProgress: true }
    case "paused": return { ...base, statusLabel: studioT("studio.update.paused.status"), detail: progressLabel ? studioT("studio.update.paused.progress", { progress: progressLabel }) : studioT("studio.update.paused.nothingYet"), tone: "neutral", primaryAction: "resume", primaryActionLabel: studioT("studio.update.resumeDownload"), primaryActionBusy: false, secondaryActions: ["cancel"], showProgress: true }
    case "verifying": return { ...base, statusLabel: studioT("studio.update.verifying.status"), detail: studioT("studio.update.verifying.detail"), tone: "info", primaryAction: "none", primaryActionLabel: studioT("studio.update.verifying.action"), primaryActionBusy: true, secondaryActions: [], showProgress: true }
    case "downloaded":
    case "ready_to_install": return { ...base, statusLabel: state.updateRequired ? studioT("studio.update.required.status", { version: shortCodevalancheDesktopVersion(state.latestVersion) }) : studioT("studio.update.ready.status", { version: shortCodevalancheDesktopVersion(state.latestVersion) }), detail: options.installsOnQuit ? studioT("studio.update.ready.installsOnQuit") : studioT("studio.update.ready.detail"), tone: "neutral", primaryAction: "install-restart", primaryActionLabel: studioT("studio.update.ready.action"), primaryActionBusy: false, secondaryActions: [], showProgress: false }
    case "installing": return { ...base, statusLabel: studioT("studio.update.installing.status"), detail: studioT("studio.update.installing.detail"), tone: "info", primaryAction: "none", primaryActionLabel: studioT("studio.update.installing.action"), primaryActionBusy: true, secondaryActions: [], showProgress: false }
    case "recovery-required": return { ...base, statusLabel: studioT("studio.update.recovery.status"), detail: failure, tone: "danger", primaryAction: "clear", primaryActionLabel: studioT("studio.update.recovery.action"), primaryActionBusy: false, secondaryActions: [], showProgress: false, errorDetail: failure, failureCodeLine, rollbackGuidance: studioT("studio.update.recovery.guidance") }
    // A failed CHECK is not a failed download. Measured on 0.2.6481,
    // 2026-09-04: the feed answered 404 for a minute while a release was being
    // published, the notice read "Update download failed" with "Try again",
    // and Try again sent a download command that returned no_update_candidate
    // -- so the notice stayed until restart with the feed long since reachable.
    // Nothing was downloaded; the way out is another check.
    case "failed": if (isCodevalancheDesktopUpdateCheckFailure(state)) {
      return { ...base, statusLabel: studioT("studio.update.checkFailed.status"), detail: failure, tone: "danger", primaryAction: "check", primaryActionLabel: studioT("studio.update.checkFailed.action"), primaryActionBusy: false, secondaryActions: [], showProgress: false, errorDetail: failure, failureCodeLine, rollbackGuidance: studioT("studio.update.checkFailed.guidance") }
    }
    return { ...base, statusLabel: studioT("studio.update.downloadFailed.status"), detail: failure, tone: "danger", primaryAction: "retry", primaryActionLabel: state.bytesDownloaded > 0 ? studioT("studio.update.resumeDownload") : studioT("studio.remaining.tryAgain"), primaryActionBusy: false, secondaryActions: state.bytesDownloaded > 0 ? ["cancel"] : [], showProgress: state.bytesDownloaded > 0, errorDetail: failure, failureCodeLine, rollbackGuidance: studioT("studio.update.downloadFailed.guidance") }
    case "up-to-date": return { ...base, statusLabel: studioT("studio.update.upToDate"), detail: state.failureCode === "update_feed_not_published" ? studioT("studio.update.failure.feedNotPublished") : `Codevalanche ${shortCodevalancheDesktopVersion(state.currentVersion)}`.trim(), tone: "success", primaryAction: "check", primaryActionLabel: studioT("studio.update.checkForUpdates"), primaryActionBusy: false, secondaryActions: [], showProgress: false }
    default: return { ...base, statusLabel: `Codevalanche ${shortCodevalancheDesktopVersion(state.currentVersion)}`.trim(), detail: state.enabled ? studioT("studio.update.checksWhenAsked") : studioT("studio.update.failure.notConfigured"), tone: "neutral", primaryAction: "check", primaryActionLabel: studioT("studio.update.checkForUpdates"), primaryActionBusy: false, secondaryActions: [], showProgress: false }
  }
}

// No "Revert to previous" (owner, 11 Oct 2026: no revert anywhere). The
// installer's own rollback after a failed install is internal, never a button.

export function formatCodevalancheUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
  return formatSharedBytes(bytes, { base: 1000, wholeFromTen: true })
}
