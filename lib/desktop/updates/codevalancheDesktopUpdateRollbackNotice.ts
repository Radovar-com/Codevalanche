/**
 * Update rollback, phase 2 (owner decision 12 Oct 2026). When an update fails,
 * the installer restores the previous version; the restored build then says so,
 * "The update to {target} did not install. Codevalanche was restored to
 * {restored}.", once, in the sidebar's update notice, until it is dismissed
 * for that attempt.
 *
 * The record is native: `lastInstall` in `updates.getState`
 * (install_rollback_recovery.rs `last_install_state`), read from the
 * installer's journal beside the executable. This module asks for it ONCE per
 * window - with a few spaced retries while the sidecar that getState proxies
 * is still starting, then never again - and keeps the dismissal as a durable
 * renderer preference keyed by the attempt: every boot has a new origin, so
 * localStorage alone forgets it at the next start.
 *
 * Builds with this notice ship `resources\build-info\capabilities\update-rollback-notice`;
 * the installer shows its own MessageBox only for a restored build without it.
 */
import { announceCodevalancheDurableRendererPreference } from "../../ui/codevalancheDurableRendererPreferenceEvents.ts"
import { resolveCodevalancheWindowWebStorage, type CodevalancheRenamedWebStorage } from "../../ui/codevalancheRenamedWebStorage.ts"

export const CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_NOTICE_DISMISSED_KEY = "codevalanche-studio:update-rollback-notice-dismissed"

export type CodevalancheDesktopLastInstall = {
  readonly outcome: "succeeded" | "rolled_back" | "incomplete"
  readonly targetVersion: string
  readonly restoredVersion: string
  readonly reason: string
  readonly attemptId: string
}

export type CodevalancheDesktopUpdateRollbackNoticeView = {
  readonly attemptId: string
  readonly targetVersion: string
  readonly restoredVersion: string
  /** W6 item 3: restored because the new version failed to start twice. */
  readonly bootFailed: boolean
  readonly manualRecovery?: boolean
}

/**
 * W6 item 3: the reason the native side reports when the new build failed to
 * start twice in a row and the previous version was restored
 * (install_rollback_recovery.rs `BOOT_FAILED_REASON_PREFIX`), followed by
 * `<stage>:<error>` (update_boot_health.rs).
 */
export const CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILED_REASON_PREFIX = "boot-failed:"

export type CodevalancheDesktopUpdateBootFailure = {
  readonly stage: string
  readonly error: string
}

const BOOT_FAILURE_FIELD = /^[0-9A-Za-z._-]{1,80}$/u

/** `{ stage, error }` of a rollback after failed starts, or null for any other reason. */
export function parseCodevalancheDesktopUpdateBootFailure(reason: string): CodevalancheDesktopUpdateBootFailure | null {
  if (!reason.startsWith(CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILED_REASON_PREFIX)) return null
  const [stage = "", error = "", ...rest] = reason.slice(CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILED_REASON_PREFIX.length).split(":")
  if (rest.length > 0 || !BOOT_FAILURE_FIELD.test(stage) || !BOOT_FAILURE_FIELD.test(error)) return null
  return { stage, error }
}

/**
 * W6 item 3: the install attempt whose failed-start report was already sent,
 * so a report leaves the device at most once per attempt (and only with the
 * analytics consent, `codevalancheStudioBootFailureReport.ts`).
 */
export const CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILURE_REPORTED_KEY = "codevalanche-studio:update-boot-failure-reported"

export function readReportedCodevalancheDesktopUpdateBootFailure(
  storage: CodevalancheRenamedWebStorage | null = resolveCodevalancheWindowWebStorage(),
): string {
  try {
    return storage?.getItem(CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILURE_REPORTED_KEY) ?? ""
  } catch {
    return ""
  }
}

export function markReportedCodevalancheDesktopUpdateBootFailure(
  attemptId: string,
  storage: CodevalancheRenamedWebStorage | null = resolveCodevalancheWindowWebStorage(),
): void {
  try {
    storage?.setItem(CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILURE_REPORTED_KEY, attemptId)
  } catch {
    // The durable preference below still keeps it for the next boot.
  }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILURE_REPORTED_KEY, attemptId)
}

type UpdatesStateBridgeLike = {
  codevalancheDesktop?: { updates?: { getState?: () => Promise<unknown> } }
}

// The host contract's bounds (codevalancheDesktopHostUpdateSchemas.ts), restated
// so the renderer bundle never loads the update schemas.
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/u
const ATTEMPT_ID = /^(?:journal|journal-[0-9A-Za-z._-]{1,120}|audit-[0-9]{1,20})$/u
const OUTCOMES = new Set(["succeeded", "rolled_back", "incomplete"])

export function normalizeCodevalancheDesktopLastInstall(value: unknown): CodevalancheDesktopLastInstall | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.outcome !== "string" || !OUTCOMES.has(raw.outcome)) return null
  if (typeof raw.targetVersion !== "string" || !VERSION.test(raw.targetVersion)) return null
  if (typeof raw.restoredVersion !== "string" || (raw.restoredVersion !== "" && !VERSION.test(raw.restoredVersion))) return null
  if (typeof raw.attemptId !== "string" || !ATTEMPT_ID.test(raw.attemptId)) return null
  return {
    outcome: raw.outcome as CodevalancheDesktopLastInstall["outcome"],
    targetVersion: raw.targetVersion,
    restoredVersion: raw.restoredVersion,
    reason: typeof raw.reason === "string" ? raw.reason.slice(0, 256) : "",
    attemptId: raw.attemptId,
  }
}

/** `undefined` while there is no answer yet: a refusal carries no `lastInstall`. */
export function readCodevalancheDesktopLastInstallAnswer(state: unknown): CodevalancheDesktopLastInstall | null | undefined {
  if (!state || typeof state !== "object" || Array.isArray(state) || !("lastInstall" in state)) return undefined
  return normalizeCodevalancheDesktopLastInstall((state as { lastInstall: unknown }).lastInstall)
}

/** Spaced, then given up: the native answer needs the sidecar, which a cold boot starts late. */
export const CODEVALANCHE_DESKTOP_LAST_INSTALL_RETRY_DELAYS_MS = Object.freeze([2_000, 5_000, 10_000, 20_000])

export async function readCodevalancheDesktopLastInstall(input: {
  readonly globalLike?: UpdatesStateBridgeLike
  readonly delaysMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
} = {}): Promise<CodevalancheDesktopLastInstall | null> {
  const getState = (input.globalLike ?? globalThis as UpdatesStateBridgeLike).codevalancheDesktop?.updates?.getState
  if (typeof getState !== "function") return null
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  const delays = input.delaysMs ?? CODEVALANCHE_DESKTOP_LAST_INSTALL_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    let answer: CodevalancheDesktopLastInstall | null | undefined
    try {
      answer = readCodevalancheDesktopLastInstallAnswer(await getState())
    } catch {
      answer = undefined
    }
    if (answer !== undefined) return answer
    if (attempt >= delays.length) return null
    await sleep(delays[attempt])
  }
}

let lastInstallOnce: Promise<CodevalancheDesktopLastInstall | null> | null = null

/** One read per window: an install changes the record only across a restart. */
export function readCodevalancheDesktopLastInstallOnce(): Promise<CodevalancheDesktopLastInstall | null> {
  lastInstallOnce ??= readCodevalancheDesktopLastInstall()
  return lastInstallOnce
}

export function readDismissedCodevalancheDesktopUpdateRollbackNotice(
  storage: CodevalancheRenamedWebStorage | null = resolveCodevalancheWindowWebStorage(),
): string {
  try {
    return storage?.getItem(CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_NOTICE_DISMISSED_KEY) ?? ""
  } catch {
    return ""
  }
}

export function dismissCodevalancheDesktopUpdateRollbackNotice(
  attemptId: string,
  storage: CodevalancheRenamedWebStorage | null = resolveCodevalancheWindowWebStorage(),
): void {
  try {
    storage?.setItem(CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_NOTICE_DISMISSED_KEY, attemptId)
  } catch {
    // The durable preference below still keeps it for the next boot.
  }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_NOTICE_DISMISSED_KEY, attemptId)
}

/** The notice is for a rollback the running build is the result of, not yet dismissed. */
export function buildCodevalancheDesktopUpdateRollbackNoticeView(
  lastInstall: CodevalancheDesktopLastInstall | null,
  dismissedAttemptId: string,
): CodevalancheDesktopUpdateRollbackNoticeView | null {
  if (!lastInstall || dismissedAttemptId === lastInstall.attemptId) return null
  if (lastInstall.outcome === "incomplete" && lastInstall.reason.startsWith("manual-recovery:")) {
    return { attemptId: lastInstall.attemptId, targetVersion: lastInstall.targetVersion, restoredVersion: "", bootFailed: false, manualRecovery: true }
  }
  if (lastInstall.outcome !== "rolled_back" || !lastInstall.restoredVersion) return null
  return {
    attemptId: lastInstall.attemptId,
    targetVersion: lastInstall.targetVersion,
    restoredVersion: lastInstall.restoredVersion,
    bootFailed: parseCodevalancheDesktopUpdateBootFailure(lastInstall.reason) !== null,
  }
}
