import type { CODEVALANCHE_DESKTOP_UPDATE_RESTART_ACTIVITY_SCHEMA } from "./host-contract/codevalancheDesktopHostUpdateSchemas.ts"

// Restated so the renderer bundle never loads the update schemas; the annotation
// fails the typecheck the day this id and its owner differ.
const RESTART_ACTIVITY_SCHEMA: typeof CODEVALANCHE_DESKTOP_UPDATE_RESTART_ACTIVITY_SCHEMA = "codevalanche.update-restart-activity@1"

type UpdatesBridgeLike = {
  codevalancheDesktop?: { updates?: {
    openStagedInstaller?: (version: string) => Promise<unknown>
    observeRestart?: (version: string, rollback: boolean) => Promise<unknown>
    installAndRestart?: (version: string, acknowledgement?: CodevalancheDesktopUpdateRestartObservation) => Promise<unknown>
    installOnQuit?: (
      version: string | { readonly version: string; readonly check: true } | { readonly skipped: string },
      quitConfirmed?: boolean,
    ) => Promise<unknown>
  } }
}

export type CodevalancheDesktopUpdateRestartObservation = {
  readonly schema: typeof CODEVALANCHE_DESKTOP_UPDATE_RESTART_ACTIVITY_SCHEMA
  readonly nonce: string; readonly fingerprint: string; readonly version: string
  readonly rollback: boolean; readonly activeTaskCount: number; readonly observedAtMs: number
}
export type CodevalancheDesktopUpdateRestartBridgeResult = {
  readonly ok: boolean; readonly error?: string
  readonly observation?: CodevalancheDesktopUpdateRestartObservation
}
type CodevalancheDesktopUpdateRestartAttemptReconciliation =
  | { readonly kind: "completed" }
  | { readonly kind: "observation_refreshed"; readonly observation: CodevalancheDesktopUpdateRestartObservation; readonly acknowledged: false }
  | { readonly kind: "refused"; readonly error: string; readonly observation: null; readonly acknowledged: false }

function normalizeObservation(value: unknown): CodevalancheDesktopUpdateRestartObservation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.schema !== RESTART_ACTIVITY_SCHEMA ||
    typeof raw.nonce !== "string" || !/^[a-f0-9]{48}$/u.test(raw.nonce) ||
    typeof raw.fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(raw.fingerprint) ||
    typeof raw.version !== "string" || typeof raw.rollback !== "boolean" ||
    !Number.isSafeInteger(raw.activeTaskCount) || Number(raw.activeTaskCount) < 0 ||
    !Number.isFinite(raw.observedAtMs)) return undefined
  return raw as CodevalancheDesktopUpdateRestartObservation
}

export function reconcileCodevalancheDesktopUpdateRestartAttempt(
  result: CodevalancheDesktopUpdateRestartBridgeResult,
): CodevalancheDesktopUpdateRestartAttemptReconciliation {
  if (result.observation) return { kind: "observation_refreshed", observation: result.observation, acknowledged: false }
  if (result.ok) return { kind: "completed" }
  return { kind: "refused", error: result.error || "staged_installer_failed", observation: null, acknowledged: false }
}

export async function openCodevalancheDesktopStagedInstaller(
  version: string,
  globalLike: UpdatesBridgeLike = globalThis as never,
): Promise<{ ok: boolean; error?: string }> {
  const open = globalLike.codevalancheDesktop?.updates?.openStagedInstaller
  if (typeof open !== "function") return { ok: false, error: "staged_installer_bridge_unavailable" }
  try {
    const result = await open(version) as { ok?: unknown; error?: unknown } | null
    return result?.ok === true ? { ok: true } : { ok: false, error: typeof result?.error === "string" ? result.error : "staged_installer_failed" }
  } catch { return { ok: false, error: "staged_installer_failed" } }
}

export async function observeCodevalancheDesktopUpdateRestart(
  version: string,
  rollback = false,
  globalLike: UpdatesBridgeLike = globalThis as never,
): Promise<CodevalancheDesktopUpdateRestartBridgeResult> {
  const observe = globalLike.codevalancheDesktop?.updates?.observeRestart
  if (typeof observe !== "function") return { ok: false, error: "staged_installer_bridge_unavailable" }
  try {
    const result = await observe(version, rollback) as { ok?: unknown; error?: unknown; observation?: unknown } | null
    const observation = normalizeObservation(result?.observation)
    return result?.ok === true && observation
      ? { ok: true, observation }
      : { ok: false, error: typeof result?.error === "string" ? result.error : "update_activity_unavailable" }
  } catch { return { ok: false, error: "update_activity_unavailable" } }
}

async function invokeVersionedBridge(
  method: "installAndRestart",
  version: string,
  globalLike: UpdatesBridgeLike,
  acknowledgement?: CodevalancheDesktopUpdateRestartObservation,
): Promise<CodevalancheDesktopUpdateRestartBridgeResult> {
  const bridge = globalLike.codevalancheDesktop?.updates?.[method]
  if (typeof bridge !== "function") return { ok: false, error: "staged_installer_bridge_unavailable" }
  try {
    const result = await bridge(version, acknowledgement) as { ok?: unknown; error?: unknown; observation?: unknown } | null
    if (result?.ok === true) return { ok: true }
    const observation = normalizeObservation(result?.observation)
    return { ok: false, error: typeof result?.error === "string" ? result.error : "staged_installer_failed", ...(observation ? { observation } : {}) }
  } catch { return { ok: false, error: "staged_installer_failed" } }
}

export function installCodevalancheDesktopUpdateAndRestart(
  version: string,
  globalLike: UpdatesBridgeLike = globalThis as never,
  acknowledgement?: CodevalancheDesktopUpdateRestartObservation,
) { return invokeVersionedBridge("installAndRestart", version, globalLike, acknowledgement) }

/**
 * Owner, 10 Oct 2026: asks the shell to install this staged version when the
 * person quits. Only the version and the person's quit answer cross; the shell
 * re-resolves, re-verifies and decides at exit. Called only from the quit gate
 * (`codevalancheDesktopUpdateInstallOnQuit.ts`).
 */
export async function armCodevalancheDesktopUpdateInstallOnQuit(
  version: string,
  quitConfirmed = false,
  globalLike: UpdatesBridgeLike = globalThis as never,
): Promise<{ ok: boolean; error?: string }> {
  const arm = globalLike.codevalancheDesktop?.updates?.installOnQuit
  if (typeof arm !== "function") return { ok: false, error: "staged_installer_bridge_unavailable" }
  try {
    const result = await arm(version, quitConfirmed === true) as { ok?: unknown; error?: unknown; armed?: unknown } | null
    if (result?.ok === true && result.armed === true) return { ok: true }
    return { ok: false, error: result?.ok === false && typeof result.error === "string" ? result.error : "update_install_on_quit_failed" }
  } catch { return { ok: false, error: "update_install_on_quit_failed" } }
}

/**
 * Residual of 10 Oct 2026: whether this staged version would install at quit
 * (no elevation, not already tried once). Arms nothing; About and the sidebar
 * promise "installs when you quit" only on `true`, and offer the one-click
 * "Restart to update" wording otherwise. `false` when it cannot be known.
 */
export async function checkCodevalancheDesktopUpdateInstallsAtQuit(
  version: string,
  globalLike: UpdatesBridgeLike = globalThis as never,
): Promise<boolean> {
  const door = globalLike.codevalancheDesktop?.updates?.installOnQuit
  if (typeof door !== "function" || !version) return false
  try {
    const result = await door({ version, check: true }) as { ok?: unknown; available?: unknown; version?: unknown } | null
    return result?.ok === true && result.available === true && result.version === version
  } catch { return false }
}

/**
 * Live bug #38: the quit gate armed nothing, and why, as a code for main.log.
 * Best effort: the quit never waits on it failing.
 */
export async function reportCodevalancheDesktopUpdateQuitArmSkipped(
  reason: string,
  globalLike: UpdatesBridgeLike = globalThis as never,
): Promise<void> {
  const door = globalLike.codevalancheDesktop?.updates?.installOnQuit
  if (typeof door !== "function" || !/^[a-z0-9_:-]{1,128}$/u.test(reason)) return
  try { await door({ skipped: reason }) } catch { /* the quit goes on */ }
}
