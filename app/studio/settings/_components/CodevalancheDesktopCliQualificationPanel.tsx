"use client"

import { CODEVALANCHE_ROUTE_NO_LIMIT, codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { readCodevalancheCodexSignInLink } from "@/lib/desktop/codevalancheCodexSignInLink"
import { StatusPill, type StatusTone } from "@/components/ui/status"
import { Button } from "@/components/ui/button"
import { codevalancheDesktopClaudeAuthRequests } from "@/lib/generated/contracts/workspace-routes/index"
import {isCodevalancheDesktopHostCliUpdateProgressEvent, type CodevalancheDesktopHostCliUpdateProgressEvent} from "@/lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas"
import {runCodevalancheDesktopCodexRuntimePackInstall,isCodevalancheDesktopCliUpdateActionDisabled,runCodevalancheDesktopCliUpdate} from "./codevalancheDesktopCliMaintenanceActions"
export {runCodevalancheDesktopCodexRuntimePackInstall,isCodevalancheDesktopCliUpdateActionDisabled,runCodevalancheDesktopCliUpdate} from "./codevalancheDesktopCliMaintenanceActions"

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"

import {
  CODEVALANCHE_DESKTOP_CLI_STATE_LABELS,
  CODEVALANCHE_DESKTOP_CLI_STATE_TONES,
  offersCodevalancheDesktopCliInAppSignIn,
  type CodevalancheDesktopCliId,
  type CodevalancheDesktopCliQualificationTone,
} from "@/lib/desktop/codevalancheDesktopCliQualification"
import {
  fetchCodevalancheDesktopRuntimeInventory,
  type CodevalancheDesktopRuntimeInventoryFetch,
} from "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient"
import type {
  CodevalancheDesktopRuntimeInventory,
  CodevalancheDesktopRuntimeInventoryCli,
  CodevalancheDesktopRuntimeInventoryProvider,
} from "@/lib/desktop/codevalancheDesktopRuntimeInventory"
import {
  classifyCodevalancheDesktopCliUpdateFailure,
  type CodevalancheDesktopCliUpdateFailureClass,
} from "@/lib/desktop/codevalancheDesktopCliUpdateContract"
import {
  subscribeCodevalancheDesktopProviderRuntimeChanged,
  publishCodevalancheDesktopProviderRuntimeChanged,
  readCodevalancheDesktopCliAutoUpdates,
  readCodevalancheDesktopCliAutoUpdateFailures,
  subscribeCodevalancheDesktopCliAutoUpdateFailures,
  forgetCodevalancheDesktopCliAutoUpdateFailure,
  CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILURE_NOTICE_AFTER,
  type CodevalancheDesktopCliAutoUpdateFailureRecord,
} from "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents"
import {
  hasRecentCodevalancheStudioCliSignInActivity,
  isCodevalancheStudioCliSignInTerminalAvailable,
  requestCodevalancheStudioCliSignInTerminal,
  watchCodevalancheStudioCliSignIn,
} from "@/app/studio/_components/codevalancheStudioCliSignInTerminal"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import {
  createCodevalancheSettingsMessage as settingsMessage,
  formatCodevalancheSettingsDate,
  formatCodevalancheSettingsTime,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization"
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts";

const CLI_STATE_LABEL_KEYS: Record<keyof typeof CODEVALANCHE_DESKTOP_CLI_STATE_LABELS, CodevalancheSettingsTranslationKey> = {
  ready: "settings.cli.state.ready",
  installed: "settings.cli.state.installed",
  auth_required: "settings.cli.state.authRequired",
  missing: "settings.cli.state.missing",
  unsupported: "settings.cli.state.unsupported",
  error: "settings.cli.state.error",
  blocked: "settings.cli.state.blocked",
}

/**
 * The one sentence a row adds, and only for what its badge and buttons do not
 * already say: a CLI that cannot run or could not be checked, a version that is
 * too old, a sign-in that stopped working or could not be confirmed, or where
 * to sign in when there is no Sign in button. A ready, installed, missing or
 * plainly signed-out row says nothing more than its badge.
 */
function localizeCodevalancheCliRemediation(cli: CodevalancheDesktopRuntimeInventoryCli): string | null {
  const label = cli.label
  if (cli.state === "blocked") return settingsT("settings.cli.remediation.blocked", { label })
  // #136: no English placeholder word inside a translated sentence.
  if (cli.state === "error") return settingsT("settings.cli.remediation.errorNoDetail", { label })
  // Codex ships inside Codevalanche: its Install button is the whole answer.
  if (cli.state === "unsupported" && cli.compatibility.kind === "unsupported" && cli.cliId !== "codex") {
    return settingsT("settings.cli.remediation.unsupported", {
      label,
      detected: cli.compatibility.detectedVersion,
      requirement: cli.compatibility.requirement,
      authority: cli.compatibility.authority,
    })
  }
  if (cli.state !== "auth_required") return null
  if (cli.readiness.kind === "credential_unverified") return settingsT("settings.cli.remediation.sessionUnverified", { label })
  // Lot C (C3, R3 F8): a row with the in-app Sign in button never points to a
  // terminal command a new person does not have.
  if (offersCodevalancheDesktopCliInAppSignIn(cli)) {
    return cli.readiness.kind === "credential_rejected"
      ? settingsT("settings.cli.remediation.sessionRejectedHere", { label, signIn: settingsT("common.signIn") })
      : null
  }
  // ZCode's own button opens its sign-in steps.
  if (cli.cliId === "zcode" && cli.readiness.kind !== "credential_rejected") return null
  const where = cli.remediation.command
    ? settingsT("settings.cli.remediation.inTerminal")
    : settingsT("settings.cli.remediation.inApp", { label })
  return cli.readiness.kind === "credential_rejected"
    ? settingsT("settings.cli.remediation.sessionRejected", { label, where })
    : settingsT("settings.cli.remediation.signIn", { label, where })
}

/**
 * Whether the row offers "Update <CLI>": a newer version Codevalanche has
 * qualified and can install over this exact executable. Only Codex moves
 * through Codevalanche (its verified runtime pack). Claude Code keeps its own
 * updater; Gemini CLI, Kimi and ZCode belong to whoever installed them.
 */
function offersCodevalancheDesktopCliUpdate(cli: CodevalancheDesktopRuntimeInventoryCli): boolean {
  if (cli.state === "missing" || cli.state === "blocked" || cli.installableNewer !== true) return false
  if (cli.recommendation?.canActivate === false) return false
  return cli.cliId === "codex"
}

type CodevalancheDesktopCliQualificationPanelProps = {
  fetchImpl?: CodevalancheDesktopRuntimeInventoryFetch
  initialInventory?: CodevalancheDesktopRuntimeInventory | null
  initialUpdateProgress?: Partial<Record<CodevalancheDesktopCliId, CodevalancheDesktopCliUpdateProgress>>
  initialUpdateStateRecovered?: boolean
  onOpenAbout?: () => void
  /** The "Update CLIs automatically" preference; the dialog owns the settings write. */
  autoUpdateControl?: ReactNode
}

export const CODEVALANCHE_DESKTOP_ZCODE_INSTALL_URL = "https://zcode.z.ai/en/docs/install"
export const CODEVALANCHE_DESKTOP_ZCODE_CONNECT_URL = "https://zcode.z.ai/en/docs/configuration"
export const CODEVALANCHE_DESKTOP_CLAUDE_SETUP_URL = "https://code.claude.com/docs/en/installation"
export { offersCodevalancheDesktopCliInAppSignIn } from "@/lib/desktop/codevalancheDesktopCliQualification"

/**
 * One sentence per failure class, each telling the person what state the CLI
 * is in and what to do next. The code itself never appears here: it stays in
 * the row's details disclosure and in main.log.
 */
const CLI_UPDATE_FAILURE_REASON_KEYS: Record<CodevalancheDesktopCliUpdateFailureClass, CodevalancheSettingsTranslationKey> = {
  rolled_back: "settings.cli.failure.rolledBack",
  nothing_changed: "settings.cli.failure.nothingChanged",
  check_timed_out: "settings.cli.failure.checkTimedOut",
  no_newer_version: "settings.cli.failure.noNewerVersion",
  restore_failed: "settings.cli.failure.restoreFailed",
  untrusted_install: "settings.cli.failure.untrustedInstall",
  updater_unavailable: "settings.cli.failure.updaterUnavailable",
  // #138: "close any terminal" only where a running copy is the known cause.
  in_use: "settings.cli.failure.inUse",
  try_again: "settings.cli.failure.tryAgain",
}

export function describeCodevalancheDesktopCliFailureReason(label: string, error: string | null | undefined): string {
  if(error==="cli_update_cli_in_use")return settingsT("settings.cli.harness.inUse",{label})
  if(error?.startsWith("harness_manifest_")||error==="cli_update_pin_manifest_invalid"||error==="cli_update_pin_manifest_expired")return settingsT("settings.cli.harness.manifestUnavailable")
  return settingsT(CLI_UPDATE_FAILURE_REASON_KEYS[classifyCodevalancheDesktopCliUpdateFailure(error)], { label })
}

/**
 * #151 (12 Oct 2026): the CLI row's sentence once its automatic update has
 * failed {@link CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILURE_NOTICE_AFTER}
 * times in a row: the version, the plain reason, the next try's local time.
 * Null while there is nothing to say - fewer failures, or the failure is about
 * a version the row no longer offers.
 */
export function describeCodevalancheDesktopCliAutoUpdateFailure(input: {
  readonly label: string
  readonly qualifiedTarget: string | null | undefined
  readonly failure: CodevalancheDesktopCliAutoUpdateFailureRecord | null | undefined
  readonly nowMs?: number
}): string | null {
  const failure = input.failure
  if (!failure || failure.count < CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILURE_NOTICE_AFTER) return null
  if (!input.qualifiedTarget || failure.target !== input.qualifiedTarget) return null
  const nowMs = input.nowMs ?? Date.now()
  const sameDay = new Date(failure.retryAtMs).toDateString() === new Date(nowMs).toDateString()
  const time = sameDay
    ? formatCodevalancheSettingsTime(failure.retryAtMs)
    : `${formatCodevalancheSettingsDate(failure.retryAtMs, { month: "short", year: false })} ${formatCodevalancheSettingsTime(failure.retryAtMs)}`
  return settingsT("settings.cli.autoUpdate.failing", {
    label: input.label,
    version: failure.target,
    reason: describeCodevalancheDesktopCliFailureReason(input.label, failure.code),
    time,
  })
}

export function describeCodevalancheDesktopCliInstallOutcome(input: {
  readonly label: string
  readonly ok: boolean
  readonly afterVersion?: string
  readonly error?: string | null
}): string {
  return input.ok
    ? input.afterVersion
      ? settingsT("settings.cli.installSucceeded", { label: input.label, version: input.afterVersion })
      : settingsT("settings.cli.installSucceededNoVersion", { label: input.label })
    : settingsT("settings.cli.installFailed", {
        label: input.label,
        reason: describeCodevalancheDesktopCliFailureReason(input.label, input.error),
      })
}

export function describeCodevalancheDesktopCliUpdateOutcome(input: {
  readonly label: string
  readonly ok: boolean
  readonly beforeVersion?: string
  readonly afterVersion?: string
  readonly error?: string | null
}): string {
  return input.ok
    ? !input.afterVersion
      ? settingsT("settings.cli.updateSucceededNoVersion", { label: input.label })
      : input.beforeVersion
        ? settingsT("settings.cli.updateSucceeded", { label: input.label, before: input.beforeVersion, after: input.afterVersion })
        : settingsT("settings.cli.updateSucceededTo", { label: input.label, after: input.afterVersion })
    : settingsT("settings.cli.updateDidNotComplete", {
        label: input.label,
        reason: describeCodevalancheDesktopCliFailureReason(input.label, input.error),
      })
}

type CodevalancheDesktopExternalNavigationGlobal = {
  readonly codevalancheDesktop?: {
    readonly openExternal?: (url: string) => Promise<{
      readonly ok?: boolean
      readonly error?: string
    } | unknown>
    readonly cliUpdates?: {
      readonly update?: (cliId: "claude" | "codex") => Promise<unknown>
      readonly install?: (cliId: "claude") => Promise<unknown>
      readonly getState?: (cliId: "claude" | "codex") => Promise<unknown>
      readonly onProgress?: (callback: (frame: unknown) => void) => (() => void)
    }
  }
}

type CodevalancheDesktopCliUpdateProgress = Pick<CodevalancheDesktopHostCliUpdateProgressEvent,
  "cliId" | "phase" | "error" | "pendingRestart" | "updatedAt" | "routeKind" | "operationId" | "sequence">

export async function recoverCodevalancheDesktopCliUpdateProgress(
  globalLike: CodevalancheDesktopExternalNavigationGlobal = globalThis as CodevalancheDesktopExternalNavigationGlobal,
): Promise<{
  readonly ok: boolean
  readonly progress: Partial<Record<"claude" | "gemini" | "kimi" | "codex", CodevalancheDesktopCliUpdateProgress>>
}> {
  const getState = globalLike.codevalancheDesktop?.cliUpdates?.getState
  if (typeof getState !== "function") return { ok: false, progress: {} }
  try {
    const rows = await Promise.all((["claude", "codex"] as const).map(async (cliId) => ({
      cliId,
      value: await getState(cliId),
    })))
    const progress: Partial<Record<"claude" | "gemini" | "kimi" | "codex", CodevalancheDesktopCliUpdateProgress>> = {}
    for (const row of rows) {
      if (row.value === null) continue
      const frame = readCodevalancheDesktopCliUpdateProgress(row.value)
      if (!frame || frame.cliId !== row.cliId) return { ok: false, progress: {} }
      progress[row.cliId] = frame
    }
    return { ok: true, progress }
  } catch {
    return { ok: false, progress: {} }
  }
}

export async function runCodevalancheDesktopCliInstall(
  cliId: "claude",
  globalLike: CodevalancheDesktopExternalNavigationGlobal = globalThis as CodevalancheDesktopExternalNavigationGlobal,
): Promise<{ readonly ok: boolean; readonly error: string | null; readonly afterVersion?: string }> {
  if (cliId !== "claude") return { ok: false, error: "cli_update_route_unavailable" }
  const install = globalLike.codevalancheDesktop?.cliUpdates?.install
  if (typeof install !== "function") return { ok: false, error: "cli_install_bridge_unavailable" }
  try {
    const result = await install(cliId)
    return result && typeof result === "object" && "ok" in result && result.ok === true
      ? { ok: true, error: null, ...( "afterVersion" in result && typeof result.afterVersion === "string" ? { afterVersion: result.afterVersion } : {}) }
      : { ok: false, error: result && typeof result === "object" && "error" in result && typeof result.error === "string" ? result.error : "cli_install_failed" }
  } catch { return { ok: false, error: "cli_install_failed" } }
}

export async function runCodevalancheDesktopNativeCliSignIn(
  cliId: "codex" | "claude" | "gemini" | "kimi",
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = codevalancheRouteFetch,
): Promise<{ readonly ok: boolean; readonly error: string | null; readonly authUrl?: string | null }> {
  const request = cliId === "claude"
    ? codevalancheDesktopClaudeAuthRequests.POST()
    : { path: cliId === "codex" ? codevalancheRoutePath("/api/codevalanche-desktop/codex/auth") : codevalancheRoutePath("/api/codevalanche-desktop/providers/qualification/sign-in"), method: "POST" }
  try {
    const response = await fetchImpl(request.path, {
      method: request.method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cliId === "gemini" || cliId === "kimi" ? { cliId } : { action: "login" }),
      // The sign-in may wait for the person to finish in the browser: no limit, only the answer.
      ...CODEVALANCHE_ROUTE_NO_LIMIT,
    })
    const body = await response.json().catch(() => null) as { ok?: unknown; error?: unknown; message?: unknown; authUrl?: unknown } | null
    if (response.ok && body?.ok === true) {
      // The Codex sign-in link is carried only when one was read, so every
      // other answer keeps its `{ ok, error }` shape on every platform.
      const authUrl = cliId === "codex" ? readCodevalancheCodexSignInLink(body.authUrl) : null
      return { ok: true, error: null, ...(authUrl ? { authUrl } : {}) }
    }
    return {
      ok: false,
      error: typeof body?.error === "string"
        ? body.error
        : typeof body?.message === "string" ? body.message : `${cliId}_sign_in_failed`,
    }
  } catch {
    return { ok: false, error: `${cliId}_sign_in_failed` }
  }
}

/**
 * Lot C (C3, Q21): the Gemini or Kimi sign-in as one PowerShell line for the
 * in-app terminal. The route builds it from the fixed, qualified sign-in plan;
 * this request can only name the CLI. `command: null` means the sign-in should
 * keep its separate window (the terminal would not see the settings it needs).
 */
export async function requestCodevalancheDesktopCliSignInTerminalCommand(
  cliId: "gemini" | "kimi",
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = codevalancheRouteFetch,
): Promise<{ readonly ok: true; readonly command: string | null } | { readonly ok: false; readonly error: string }> {
  try {
    const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/providers/qualification/sign-in"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cliId, surface: "terminal" }),
    })
    const body = await response.json().catch(() => null) as { ok?: unknown; outcome?: unknown; command?: unknown; error?: unknown } | null
    if (response.ok && body?.ok === true) {
      return body.outcome === "terminal_command" && typeof body.command === "string" && body.command.trim()
        ? { ok: true, command: body.command }
        : { ok: true, command: null }
    }
    return { ok: false, error: typeof body?.error === "string" ? body.error : `${cliId}_sign_in_failed` }
  } catch {
    return { ok: false, error: `${cliId}_sign_in_failed` }
  }
}

export async function openCodevalancheDesktopZCodeInstallDocs(
  globalLike: CodevalancheDesktopExternalNavigationGlobal = globalThis as CodevalancheDesktopExternalNavigationGlobal,
): Promise<{ readonly ok: boolean; readonly error: string | null }> {
  const openExternal = globalLike.codevalancheDesktop?.openExternal
  if (typeof openExternal !== "function") {
    return { ok: false, error: "desktop_external_navigation_unavailable" }
  }
  try {
    const result = await openExternal(CODEVALANCHE_DESKTOP_ZCODE_INSTALL_URL)
    if (result && typeof result === "object" && "ok" in result && result.ok === false) {
      return {
        ok: false,
        error: "error" in result && typeof result.error === "string"
          ? result.error
          : "zcode_install_guide_unavailable",
      }
    }
    return { ok: true, error: null }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "zcode_install_guide_unavailable",
    }
  }
}

export async function openCodevalancheDesktopZCodeConnectDocs(
  globalLike: CodevalancheDesktopExternalNavigationGlobal = globalThis as CodevalancheDesktopExternalNavigationGlobal,
): Promise<{ readonly ok: boolean; readonly error: string | null }> {
  const openExternal = globalLike.codevalancheDesktop?.openExternal
  if (typeof openExternal !== "function") {
    return { ok: false, error: "desktop_external_navigation_unavailable" }
  }
  try {
    const result = await openExternal(CODEVALANCHE_DESKTOP_ZCODE_CONNECT_URL)
    if (result && typeof result === "object" && "ok" in result && result.ok === false) {
      return {
        ok: false,
        error: "error" in result && typeof result.error === "string"
          ? result.error
          : "zcode_connection_guide_unavailable",
      }
    }
    return { ok: true, error: null }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "zcode_connection_guide_unavailable",
    }
  }
}

export async function openCodevalancheDesktopClaudeSetupDocs(
  globalLike: CodevalancheDesktopExternalNavigationGlobal = globalThis as CodevalancheDesktopExternalNavigationGlobal,
): Promise<{ readonly ok: boolean; readonly error: string | null }> {
  const openExternal = globalLike.codevalancheDesktop?.openExternal
  if (typeof openExternal !== "function") {
    return { ok: false, error: "desktop_external_navigation_unavailable" }
  }
  try {
    const result = await openExternal(CODEVALANCHE_DESKTOP_CLAUDE_SETUP_URL)
    if (result && typeof result === "object" && "ok" in result && result.ok === false) {
      return {
        ok: false,
        error: "error" in result && typeof result.error === "string"
          ? result.error
          : "claude_setup_guide_unavailable",
      }
    }
    return { ok: true, error: null }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "claude_setup_guide_unavailable",
    }
  }
}

export async function runCodevalancheDesktopRuntimeInventoryCheck(input: {
  readonly fetchImpl?: CodevalancheDesktopRuntimeInventoryFetch
  readonly refresh: boolean
  readonly previousInventory?: CodevalancheDesktopRuntimeInventory | null
}): Promise<{
  readonly inventory: CodevalancheDesktopRuntimeInventory | null
  readonly error: string | null
  readonly stale: boolean
}> {
  const result = await fetchCodevalancheDesktopRuntimeInventory({
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    refresh: input.refresh,
  })
  if (result.ok && result.inventory) return { inventory: result.inventory, error: null, stale: false }
  return {
    inventory: input.previousInventory ?? null,
    error: result.error,
    stale: input.previousInventory !== null && input.previousInventory !== undefined,
  }
}

/**
 * Presents a persisted startup snapshot immediately, then performs at most one
 * forced observation so Settings cannot remain pinned to pre-launch evidence.
 * This is presentation convergence only; dispatch never consumes this cache.
 */
export async function convergeCodevalancheDesktopRuntimeInventoryOnMount(input: {
  readonly fetchImpl?: CodevalancheDesktopRuntimeInventoryFetch
  readonly initialInventory?: CodevalancheDesktopRuntimeInventory | null
  /**
   * Lot C (C3): take the live observation even when the snapshot is not the
   * startup cache — a CLI sign-in was just out (usually finished in the bottom
   * terminal while Settings was closed), so the snapshot may predate it.
   */
  readonly forceRefresh?: boolean
  readonly onSnapshot: (result: {
    readonly inventory: CodevalancheDesktopRuntimeInventory | null
    readonly error: string | null
    readonly stale: boolean
  }) => void
}): Promise<void> {
  let current = input.initialInventory ?? null
  if (current) {
    input.onSnapshot({ inventory: current, error: null, stale: false })
  } else {
    const initial = await runCodevalancheDesktopRuntimeInventoryCheck({
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      refresh: false,
    })
    input.onSnapshot(initial)
    current = initial.inventory
  }
  if (current?.freshness.source !== "startup_cache" && !input.forceRefresh) return
  const observed = await runCodevalancheDesktopRuntimeInventoryCheck({
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    refresh: true,
    previousInventory: current,
  })
  input.onSnapshot(observed)
}

const TONE_PILL: Record<CodevalancheDesktopCliQualificationTone, StatusTone> = {
  success: "success",
  warning: "warning",
  danger: "danger",
  muted: "neutral",
}

export function CodevalancheDesktopCliQualificationPanel({
  fetchImpl,
  initialInventory = null,
  initialUpdateProgress = {},
  initialUpdateStateRecovered = false,
  onOpenAbout,
  autoUpdateControl,
}: CodevalancheDesktopCliQualificationPanelProps) {
  const [inventory, setInventory] = useState<CodevalancheDesktopRuntimeInventory | null>(initialInventory)
  const [error, setError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(initialInventory === null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [maintenanceNotice, setMaintenanceNotice] = useState<CodevalancheSettingsMessage | string | null>(null)
  const announceMaintenance = (notice: CodevalancheSettingsMessage | string | null, _code: string | null = null) => {
    setMaintenanceNotice(notice)
  }
  const [updateProgress, setUpdateProgress] = useState<Partial<Record<CodevalancheDesktopCliId, CodevalancheDesktopCliUpdateProgress>>>(initialUpdateProgress)
  const [updateStateRecovered, setUpdateStateRecovered] = useState(initialUpdateStateRecovered)
  // #151: an automatic update failing in the background re-renders the rows.
  const [, setAutoUpdateFailureRevision] = useState(0)
  useEffect(() => subscribeCodevalancheDesktopCliAutoUpdateFailures(() => setAutoUpdateFailureRevision((value) => value + 1)), [])
  const providerRefreshInFlightRef = useRef(false)
  const inventoryRef = useRef(inventory)
  inventoryRef.current = inventory
  function publishCliMutation() {
    const refreshing=providerRefreshInFlightRef.current
    providerRefreshInFlightRef.current=true
    try{publishCodevalancheDesktopProviderRuntimeChanged()}finally{providerRefreshInFlightRef.current=refreshing}
  }

  const load = useCallback(async (refresh: boolean, previousInventory: CodevalancheDesktopRuntimeInventory | null = null) => {
    const result = await runCodevalancheDesktopRuntimeInventoryCheck({
      ...(fetchImpl ? { fetchImpl } : {}),
      refresh,
      previousInventory,
    })
    setInventory(result.inventory)
    setError(result.error)
  }, [fetchImpl])

  useEffect(() => {
    let cancelled = false
    if (initialInventory === null) setIsLoading(true)
    void convergeCodevalancheDesktopRuntimeInventoryOnMount({
      ...(fetchImpl ? { fetchImpl } : {}),
      initialInventory,
      forceRefresh: hasRecentCodevalancheStudioCliSignInActivity(),
      onSnapshot: (result) => {
        if (cancelled) return
        setInventory(result.inventory)
        setError(result.error)
      },
    })
      .catch(() => {
        if (!cancelled) setError("runtime_inventory_unavailable")
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
    })
    return () => { cancelled = true }
  }, [fetchImpl, initialInventory])

  useEffect(() => subscribeCodevalancheDesktopProviderRuntimeChanged(() => {
    if (providerRefreshInFlightRef.current) return
    providerRefreshInFlightRef.current = true
    setIsRefreshing(true)
    void load(true, inventoryRef.current).finally(() => {
      providerRefreshInFlightRef.current = false
      setIsRefreshing(false)
    })
  }), [load])

  useEffect(() => {
    let cancelled = false
    const bridge = (globalThis as CodevalancheDesktopExternalNavigationGlobal).codevalancheDesktop?.cliUpdates
    const unsubscribe = typeof bridge?.onProgress === "function" ? bridge.onProgress((frame) => {
      const progress = readCodevalancheDesktopCliUpdateProgress(frame)
      if (!progress) return
      setUpdateProgress((current) => mergeCodevalancheDesktopCliUpdateProgress(current, progress))
    }) : () => {}
    void recoverCodevalancheDesktopCliUpdateProgress().then((recovered) => {
      if (cancelled) return
      if (recovered.ok) {
        setUpdateProgress((current) => mergeRecoveredCodevalancheDesktopCliUpdateProgress(current, recovered.progress))
      }
      setUpdateStateRecovered(recovered.ok)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  async function onRefresh() {
    setIsRefreshing(true)
    try { await load(true, inventory) } finally { setIsRefreshing(false) }
  }

  async function onInstallZCode() {
    const result = await openCodevalancheDesktopZCodeInstallDocs()
    announceMaintenance(result.ok
      ? settingsMessage("settings.cli.openedTheOfficialZcodeInstallGuideAfterInstallation")
      : settingsMessage("settings.cli.openZCodeInstallFailed", { url: CODEVALANCHE_DESKTOP_ZCODE_INSTALL_URL }), result.ok ? null : result.error)
  }

  async function onConnectZCode() {
    const result = await openCodevalancheDesktopZCodeConnectDocs()
    announceMaintenance(result.ok
      ? settingsMessage("settings.cli.openedTheOfficialZcodeConnectionStepsSignIn")
      : settingsMessage("settings.cli.openZCodeConnectionFailed", { url: CODEVALANCHE_DESKTOP_ZCODE_CONNECT_URL }), result.ok ? null : result.error)
  }

  async function onInstallCli(cliId: "claude", label: string) {
    const result = await runCodevalancheDesktopCliInstall(cliId)
    announceMaintenance(describeCodevalancheDesktopCliInstallOutcome({ label, ...result }), result.ok ? null : result.error ?? null)
    if (result.ok) await load(true, inventory)
  }

  async function onSignInNativeCli(cliId: "codex" | "claude" | "gemini" | "kimi") {
    announceMaintenance(null)
    const label = inventory?.providers.find((provider) => provider.cli?.cliId === cliId)?.cli?.label ?? cliId
    // Lot C (C3, Q21): Gemini and Kimi sign in in the terminal at the bottom of
    // the window when a project is open; Settings closes so it can be used, and
    // the row checks again when that session ends or the window gets focus.
    if ((cliId === "gemini" || cliId === "kimi") && isCodevalancheStudioCliSignInTerminalAvailable()) {
      const terminal = await requestCodevalancheDesktopCliSignInTerminalCommand(cliId)
      if (!terminal.ok) {
        announceMaintenance(settingsMessage("settings.cli.signInDidNotStart", { label }), terminal.error)
        return
      }
      if (terminal.command && requestCodevalancheStudioCliSignInTerminal({
        cliId,
        command: terminal.command,
        fallback: () => { void runCodevalancheDesktopNativeCliSignIn(cliId).then((outside) => { if (outside.ok) watchCodevalancheStudioCliSignIn() }) },
      })) return
    }
    const result = await runCodevalancheDesktopNativeCliSignIn(cliId)
    if (!result.ok) {
      // A sign-in that did not start used to be reported as "The {label}
      // update did not complete ({code})" — wrong action, raw code.
      announceMaintenance(settingsMessage("settings.cli.signInDidNotStart", { label }), result.error)
      return
    }
    if (cliId === "gemini" || cliId === "kimi") {
      // The separate window: say where the sign-in went, and check again when
      // the person comes back to Codevalanche.
      announceMaintenance(settingsMessage("settings.cli.signInOpenedOutside", { label }))
      watchCodevalancheStudioCliSignIn()
    }
    await load(true, inventory)
  }

  async function onUpdateCli(cliId: "claude" | "codex",requestedFrom?:"bundled"|"manifest") {
    announceMaintenance(null)
    if (cliId === "codex") {
      setUpdateProgress((current) => ({
        ...current,
        codex: {
          schema: "codevalanche.desktop.cli-update-progress@2",
          cliId: "codex",
          phase: "validating",
          error: null,
          pendingRestart: false,
          updatedAt: Date.now(),
          routeKind: null,
          operationId: `codevalanche.runtime-pack/codex/${Date.now()}`,
          sequence: (current.codex?.sequence ?? 0) + 1,
        },
      }))
      const recommendation=inventory?.providers.find(provider=>provider.cli?.cliId==="codex")?.cli?.recommendation
      // "bundled" is the Install action of a missing or too-old Codex: the copy
      // this Codevalanche build ships. An update takes the qualified version.
      const installed = await runCodevalancheDesktopCodexRuntimePackInstall(fetchImpl ?? codevalancheRouteFetch,requestedFrom==="bundled"?undefined:requestedFrom==="manifest"||recommendation?.source==="manifest"?"manifest":undefined)
      if (!installed.ok) {
        // The row says what happened, with the code behind its Details.
        setUpdateProgress((current) => ({
          ...current,
          codex: current.codex ? { ...current.codex, phase: "failed", error: installed.error, updatedAt: Date.now(), sequence: current.codex.sequence + 1 } : undefined,
        }))
        return
      }
      forgetCodevalancheDesktopCliAutoUpdateFailure("codex")
      const refreshed = await runCodevalancheDesktopRuntimeInventoryCheck({
        ...(fetchImpl ? { fetchImpl } : {}),
        refresh: true,
        previousInventory: inventory,
      })
      setInventory(refreshed.inventory)
      setError(refreshed.error)
      publishCliMutation()
      setUpdateProgress((current) => ({
        ...current,
        codex: current.codex ? { ...current.codex, phase: refreshed.error ? "failed" : "complete", error: refreshed.error, updatedAt: Date.now(), sequence: current.codex.sequence + 1 } : undefined,
      }))
      return
    }
    const sequenceBefore = updateProgress[cliId]?.sequence ?? 0
    const result = await runCodevalancheDesktopCliUpdate(cliId)
    const label = inventory?.providers.find((provider) => provider.cli?.cliId === cliId)?.cli?.label ?? cliId
    if (!result.ok) {
      // One place for the failure: the row. The host usually reports it there
      // already; when it could not (no bridge, no answer), the row gets it here.
      setUpdateProgress((current) => current[cliId]?.phase === "failed" && current[cliId]!.sequence > sequenceBefore ? current : {
        ...current,
        [cliId]: {
          schema: "codevalanche.desktop.cli-update-progress@2",
          cliId,
          phase: "failed",
          error: result.error ?? "cli_update_failed",
          pendingRestart: false,
          updatedAt: Date.now(),
          routeKind: current[cliId]?.routeKind ?? null,
          operationId: current[cliId]?.operationId ?? `codevalanche.cli-update/${cliId}/${Date.now()}`,
          sequence: (current[cliId]?.sequence ?? 0) + 1,
        },
      })
      return
    }
    forgetCodevalancheDesktopCliAutoUpdateFailure(cliId)
    if (result.outcome === "pending_restart") {
      announceMaintenance(settingsMessage("settings.cli.codevalancheUpdateIsStagedRestartCodevalancheToReplace", { update: result.stagedVersion ?? "update" }))
      return
    }
    const refreshed = await runCodevalancheDesktopRuntimeInventoryCheck({
      ...(fetchImpl ? { fetchImpl } : {}),
      refresh: true,
      previousInventory: inventory,
    })
    setInventory(refreshed.inventory)
    setError(refreshed.error)
    publishCliMutation()
    // Lot C (C3): the refresh's code used to sit inside the sentence; it is
    // support detail, so it goes to the notice's Details disclosure.
    announceMaintenance(refreshed.error
      ? settingsMessage("settings.cli.inventoryRefreshAfterUpdateFailed", { label })
      : describeCodevalancheDesktopCliUpdateOutcome({
          label, ok: true, beforeVersion: result.beforeVersion, afterVersion: result.afterVersion,
        }), refreshed.error)
  }

  const cliProviders = inventory?.providers.filter((provider) => provider.cli !== null) ?? []
  const autoUpdated = readCodevalancheDesktopCliAutoUpdates()
  const autoUpdateFailures = readCodevalancheDesktopCliAutoUpdateFailures()
  return (
    // Same anatomy as every Settings group (owner, 12 Oct 2026): the title and its one action sit above the card.
    <section data-testid="codevalanche-cli-qualification-panel" className={SETTINGS_GROUP_CLASS}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.cli.installedClis")}</h3>
        {isRefreshing || isLoading ? <StatusPill tone="neutral" role="status">{settingsT("common.checking")}</StatusPill> : (
          <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-cli-qualification-refresh" onClick={() => void onRefresh()} className="rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface">
            {settingsT("settings.cli.harness.check")}
          </Button>
        )}
      </header>
      <div className={SETTINGS_CARD_CLASS}>
      {autoUpdateControl ? <div className="border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0">{autoUpdateControl}</div> : null}
      {/* R3-9 (lane B4): "Could not read the runtime inventory
          (runtime_inventory_unavailable)" — the sentence is plain now and the
          diagnostic stays out of the interface. */}
      {error ? (
        <div data-testid="codevalanche-cli-qualification-error" className="px-4 py-3 text-platform-caption text-[var(--cv-danger)]">
          <p>{settingsT("settings.cli.inventoryReadFailed")}</p>
        </div>
      ) : null}
      {maintenanceNotice ? (
        <div className="border-b border-[var(--cv-border-subtle)] px-4 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
          <p data-testid="codevalanche-cli-qualification-notice" role="status">{typeof maintenanceNotice === "string" ? maintenanceNotice : translateCodevalancheSettingsMessage(maintenanceNotice)}</p>

        </div>
      ) : null}
      {isLoading && !inventory ? <p className="px-4 py-3 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.cli.checkingInstalledCommandLineTools")}</p> : null}
      {inventory ? <ul className="divide-y divide-[var(--cv-border-subtle)]">{cliProviders.map((provider) => <CliInventoryRow key={provider.cli!.cliId} provider={provider} updateProgress={updateProgress[provider.cli!.cliId]} updateStateRecovered={updateStateRecovered} onUpdateCli={onUpdateCli} onInstallCli={onInstallCli} onSignInNativeCli={onSignInNativeCli} onOpenAbout={onOpenAbout} onInstallZCode={onInstallZCode} onConnectZCode={onConnectZCode} autoUpdatedVersion={autoUpdated[provider.cli!.cliId]?.version ?? null} autoUpdateFailure={autoUpdateFailures[provider.cli!.cliId] ?? null} />)}</ul> : null}
      </div>
    </section>
  )
}

function CliInventoryRow(input: {
  readonly provider: CodevalancheDesktopRuntimeInventoryProvider
  readonly updateProgress?: CodevalancheDesktopCliUpdateProgress
  readonly updateStateRecovered: boolean
  readonly onUpdateCli: (cliId: "claude" | "codex",from?:"bundled"|"manifest") => void
  readonly onInstallCli: (cliId: "claude", label: string) => void
  readonly onSignInNativeCli: (cliId: "codex" | "claude" | "gemini" | "kimi") => void
  readonly onOpenAbout?: () => void
  /** Set when this session's automatic update installed it; shown only while it is still the running version. */
  readonly autoUpdatedVersion?: string | null
  /** #151: this session's automatic update of this CLI, while it keeps failing. */
  readonly autoUpdateFailure?: CodevalancheDesktopCliAutoUpdateFailureRecord | null
  readonly onInstallZCode: () => void
  readonly onConnectZCode: () => void
}) {
  const cli = input.provider.cli!
  const tone = CODEVALANCHE_DESKTOP_CLI_STATE_TONES[cli.state]
  // Only Claude Code has an official installer Codevalanche runs; Gemini CLI and Kimi are the person's own,
  // so no control is shown that the update host would refuse.
  const installRunnable = cli.cliId === "claude" && cli.state === "missing"
  const updateOffered = offersCodevalancheDesktopCliUpdate(cli)
  // Codex ships inside Codevalanche. When that copy is missing or too old and
  // no newer qualified version is on offer, Install puts this build's copy back.
  const codexInstallRunnable = cli.cliId === "codex" && (cli.state === "missing" || cli.state === "unsupported") && !updateOffered
  const updateDisabled = isCodevalancheDesktopCliUpdateActionDisabled(
    input.updateProgress,
    input.updateStateRecovered,
    cli.updateRoute.kind,
  )
  const updateBusy = input.updateProgress?.phase === "validating"
    || input.updateProgress?.phase === "updating"
    || input.updateProgress?.phase === "rechecking"
  const updateFailed = input.updateProgress?.phase === "failed"
  const restartPending = input.updateProgress?.phase === "complete" && input.updateProgress.pendingRestart
  // #151: automatic updates of the offered version keep failing. The row says
  // why and when the next try is, and its Update button becomes Try again.
  // A click in progress or failed speaks for itself instead.
  const autoUpdateFailing = updateOffered && !updateBusy && !updateFailed
    ? describeCodevalancheDesktopCliAutoUpdateFailure({ label: cli.label, qualifiedTarget: cli.qualifiedTarget, failure: input.autoUpdateFailure })
    : null
  // Progress is shown only while the operation runs; a finished one leaves the new version behind.
  const progressValue = input.updateProgress?.phase === "validating"
    ? 10
    : input.updateProgress?.phase === "rechecking"
      ? 85
      : undefined
  const remediation = localizeCodevalancheCliRemediation(cli)
  return (
    <li className="min-w-0 px-4 py-3" data-testid={`codevalanche-cli-qualification-row-${cli.cliId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-platform-caption font-medium text-[var(--cv-fg)]">{cli.label}</span>
        <StatusPill data-testid={`codevalanche-cli-qualification-state-${cli.cliId}`} tone={TONE_PILL[tone]}>{settingsT(CLI_STATE_LABEL_KEYS[cli.state])}</StatusPill>
        {cli.detectedVersion ? <span className="text-platform-caption text-[var(--cv-fg-muted)]">v{cli.detectedVersion}</span> : null}
        {input.autoUpdatedVersion && input.autoUpdatedVersion === cli.detectedVersion ? <span data-testid={`codevalanche-cli-qualification-auto-updated-${cli.cliId}`} className="text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.cli.autoUpdate.updatedTo", { version: input.autoUpdatedVersion })}</span> : null}
        {updateOffered ? <StatusPill data-testid={`codevalanche-cli-qualification-update-available-${cli.cliId}`} tone="warning">{settingsT("settings.cli.updateAvailable")}</StatusPill> : null}
      </div>
      {remediation ? <p data-testid={`codevalanche-cli-qualification-remediation-${cli.cliId}`} className="mt-2 text-platform-caption text-[var(--cv-fg)]">{remediation}</p> : null}
      {remediation && cli.remediation.command && !offersCodevalancheDesktopCliInAppSignIn(cli) ? <code className="mt-1 inline-block rounded-[var(--cv-radius-control)] bg-muted px-2 py-0 font-mono text-platform-caption">{cli.remediation.command}</code> : null}
      {installRunnable && input.updateStateRecovered && !updateBusy && !restartPending ? <Button variant="native" size="unstyled" type="button" data-testid={`codevalanche-cli-qualification-install-${cli.cliId}`} onClick={() => input.onInstallCli(cli.cliId as "claude", cli.label)} className="mt-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface">{settingsT("settings.cli.installAction", { label: cli.label })}</Button> : null}
      {codexInstallRunnable && !updateDisabled ? (
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-cli-qualification-install-codex"
          onClick={() => input.onUpdateCli("codex","bundled")}
          className="mt-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface"
        >
          {updateBusy ? describeCodevalancheDesktopCliUpdateProgress(input.updateProgress?.phase ?? "updating") : settingsT("settings.cli.installAction", { label: cli.label })}
        </Button>
      ) : null}
      {cli.state === "missing" && cli.cliId === "zcode" ? (
        <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-cli-qualification-install-zcode" onClick={() => input.onInstallZCode()} className="mt-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface">{settingsT("settings.cli.openZcodeInstallGuide")}</Button>
      ) : null}
      {cli.state === "auth_required" && cli.cliId === "zcode" ? (
        <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-cli-qualification-sign-in-zcode" onClick={() => input.onConnectZCode()} className="mt-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface">{settingsT("settings.cli.openZcodeSignInSteps")}</Button>
      ) : null}
      {offersCodevalancheDesktopCliInAppSignIn(cli) ? (
        <Button variant="native" size="unstyled" type="button" data-testid={`codevalanche-cli-qualification-sign-in-${cli.cliId}`} onClick={() => input.onSignInNativeCli(cli.cliId as "codex" | "claude" | "gemini" | "kimi")} className="mt-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface">{settingsT("common.signIn")}</Button>
      ) : null}
      {updateOffered || updateBusy || updateFailed || restartPending ? (
        <div className="min-w-0">
          {updateOffered && !updateDisabled ? (
            <Button variant="native" size="unstyled"
              type="button"
              data-testid={`codevalanche-cli-qualification-update-${cli.cliId}`}
              onClick={() => input.onUpdateCli(cli.cliId as "claude" | "codex")}
              className="mt-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface"
            >
              {updateBusy
                ? describeCodevalancheDesktopCliUpdateProgress(input.updateProgress?.phase ?? "updating")
                : autoUpdateFailing
                  ? settingsT("common.tryAgain")
                  : settingsT("settings.cli.updateAction", { label: cli.label })}
            </Button>
          ) : null}
          {autoUpdateFailing ? (
            <div className="mt-2" role="status">
              <p data-testid={`codevalanche-cli-qualification-auto-update-failing-${cli.cliId}`} className="text-platform-caption text-[var(--cv-danger)]">{autoUpdateFailing}</p>
            </div>
          ) : null}
          {updateFailed ? (
            <div className="mt-2" role="status">
              <p data-testid={`codevalanche-cli-qualification-failure-${cli.cliId}`} className="text-platform-caption text-[var(--cv-danger)]">{describeCodevalancheDesktopCliFailureReason(cli.label, input.updateProgress?.error)}</p>
            </div>
          ) : null}
          {restartPending ? <p className="mt-2 text-platform-caption text-[var(--cv-warning)]" role="status">{settingsT("settings.cli.updateStagedRestartCodevalancheToUseTheBundled")}</p> : null}
          {updateBusy ? (
            <progress
              data-testid={`codevalanche-cli-qualification-progress-${cli.cliId}`}
              value={progressValue}
              max={100}
              aria-label={settingsT("settings.cli.maintenanceProgress", { label: cli.label })}
              className="mt-2 block h-1 w-full overflow-hidden rounded-[var(--cv-radius-pill)] accent-[var(--cv-accent)]"
            />
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

function readCodevalancheDesktopCliUpdateProgress(value: unknown): CodevalancheDesktopCliUpdateProgress | null {
  return isCodevalancheDesktopHostCliUpdateProgressEvent(value) ? value : null
}

export function mergeCodevalancheDesktopCliUpdateProgress(
  current: Partial<Record<CodevalancheDesktopCliId, CodevalancheDesktopCliUpdateProgress>>,
  incoming: CodevalancheDesktopCliUpdateProgress,
): Partial<Record<CodevalancheDesktopCliId, CodevalancheDesktopCliUpdateProgress>> {
  if (!isCodevalancheDesktopHostCliUpdateProgressEvent(incoming)) return current
  const existing = current[incoming.cliId]
  return existing && existing.sequence >= incoming.sequence
    ? current
    : { ...current, [incoming.cliId]: incoming }
}

function mergeRecoveredCodevalancheDesktopCliUpdateProgress(
  current: Partial<Record<CodevalancheDesktopCliId, CodevalancheDesktopCliUpdateProgress>>,
  recovered: Partial<Record<"claude" | "gemini" | "kimi" | "codex", CodevalancheDesktopCliUpdateProgress>>,
): Partial<Record<CodevalancheDesktopCliId, CodevalancheDesktopCliUpdateProgress>> {
  let merged = current
  for (const progress of Object.values(recovered)) {
    if (progress) merged = mergeCodevalancheDesktopCliUpdateProgress(merged, progress)
  }
  return merged
}

/** The running phase, shown on the action button while it is disabled. */
function describeCodevalancheDesktopCliUpdateProgress(
  phase: CodevalancheDesktopCliUpdateProgress["phase"],
): string {
  if (phase === "validating") return settingsT("settings.cli.validating")
  if (phase === "rechecking") return settingsT("settings.cli.reChecking")
  return settingsT("settings.cli.updating")
}
