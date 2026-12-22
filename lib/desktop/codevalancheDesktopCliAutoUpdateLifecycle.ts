import { CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS } from "./updates/codevalancheDesktopAppUpdateLifecycle.ts"
import type { CodevalancheDesktopRuntimeInventory } from "./codevalancheDesktopRuntimeInventory.ts"
import { isCodevalancheDesktopHostCliVersionToken } from "./host-contract/codevalancheDesktopHostCliUpdateSchemas.ts"

/**
 * Automatic CLI updates (owner, 10 Oct 2026).
 *
 * Codex moves to the version Codevalanche qualified - the
 * one signed into the harness manifest - in the background, invisibly, and only
 * while that CLI has no run. The doors are the ones a Settings click uses (the
 * runtime-pack route for Codex), so the
 * update gate, the canary and the rollback a failed start triggers are theirs,
 * not a second copy here. Claude Code's own updater runs only in an interactive
 * session and Codevalanche runs it headless, so its official native install is
 * moved here too, by the vendor's own `claude update`, to the version its release
 * channel publishes (22 Dec 2026: it had stayed behind and did not know the new
 * models). An install the person turned updates off for, or that came from npm, is
 * never touched. Other CLIs use the owner's installation.
 *
 * Ticked by the sidebar's existing update poll (it is the surface that is always
 * mounted): once shortly after launch, then on the app update check's cadence.
 * One CLI at a time; a failed version backs off per CLI and is never retried in
 * a tight loop; a CLI that is busy, or whose activity cannot be verified, is
 * asked again after a wait that grows from minutes to the update cadence.
 *
 * Every run reports one decision per CLI (`report`), which the Studio writes to
 * sidecar.log: on 11 Oct 2026 Codex silently never updated and no line said why.
 * There is no revert (owner, 11 Oct 2026): the only rollback is the install's
 * own, after a failed activation.
 */

export type CodevalancheDesktopCliAutoUpdateCliId = "codex" | "claude"

const AUTOMATIC_ROUTES: Readonly<Record<CodevalancheDesktopCliAutoUpdateCliId, string>> = {
  codex: "codevalanche_release",
  claude: "claude_native_self_update",
}

/** The CLIs the app itself updates in the background; the Settings switch names exactly these. */
export const CODEVALANCHE_DESKTOP_AUTOMATIC_CLI_IDS: readonly CodevalancheDesktopCliAutoUpdateCliId[] = Object.freeze(
  Object.keys(AUTOMATIC_ROUTES) as CodevalancheDesktopCliAutoUpdateCliId[],
)

/** About a minute after launch: past startup work, before anyone has to wait. */
export const CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_STARTUP_DELAY_MS = 60_000
/** After a failed version: 30 min, doubling to a day, per CLI and target. */
export const CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_BACKOFF_BASE_MS = 30 * 60_000
export const CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_BACKOFF_MAX_MS = 24 * 60 * 60_000
/** After "in use" or a busy refusal: 2 min, doubling, never longer than the update cadence. */
export const CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_BUSY_WAIT_BASE_MS = 2 * 60_000
/**
 * One CLI's automatic update failing, as its Settings row shows it. #151
 * (12 Oct 2026): Codex failed to download for 11 hours, retried every 30-60
 * min, and only sidecar.log knew.
 */
export type CodevalancheDesktopCliAutoUpdateFailure = {
  readonly cliId: CodevalancheDesktopCliAutoUpdateCliId
  /** The qualified version that could not be installed. */
  readonly target: string
  readonly code: string
  /** Failures of this target in a row, this session. */
  readonly count: number
  /** When the lifecycle tries again on its own (epoch ms). */
  readonly retryAtMs: number
}

export type CodevalancheDesktopCliAutoUpdateCandidate = {
  readonly cliId: CodevalancheDesktopCliAutoUpdateCliId
  readonly target: string
}

export type CodevalancheDesktopCliAutoUpdateSkipReason =
  | "manual_only"
  | "route_unavailable"
  | "not_qualified"
  | "up_to_date"
  | "already_applied"
  | "backoff"
  | "busy_wait"
  | "in_use"
  | "active_state_unknown"
  | "disabled"

const SKIP_REASONS: ReadonlySet<string> = new Set<CodevalancheDesktopCliAutoUpdateSkipReason>([
  "manual_only", "route_unavailable", "not_qualified", "up_to_date", "already_applied", "backoff", "busy_wait", "in_use", "active_state_unknown", "disabled",
])

type Skip = { readonly cliId: string; readonly reason: CodevalancheDesktopCliAutoUpdateSkipReason; readonly target?: string; readonly detail?: string }

export type CodevalancheDesktopCliAutoUpdateApplyResult =
  | { readonly kind: "updated"; readonly version: string }
  /** Accepted, takes effect at the next restart: applied, not announced. */
  | { readonly kind: "staged" }
  /** The CLI or its update gate was busy: not the version's fault, no backoff. */
  | { readonly kind: "busy"; readonly code: string }
  | { readonly kind: "failed"; readonly code: string }

export type CodevalancheDesktopCliAutoUpdateTickResult =
  | { readonly outcome: "not_due" | "disabled" | "settings_unavailable" | "inventory_unavailable" }
  | {
      readonly outcome: "ran"
      readonly attempts: readonly { readonly cliId: CodevalancheDesktopCliAutoUpdateCliId; readonly target: string; readonly result: CodevalancheDesktopCliAutoUpdateApplyResult }[]
      readonly skipped: readonly Skip[]
    }

/**
 * One CLI's decision in one run, as sidecar.log carries it: codes and version
 * tokens only, never a path, an account or free text.
 */
export type CodevalancheDesktopCliAutoUpdateDecision = {
  readonly cliId: string
  readonly decision: "skipped" | "attempted"
  /** The qualified version it was about, when there is one. */
  readonly target: string | null
  readonly reason?: CodevalancheDesktopCliAutoUpdateSkipReason
  /** Why the route is unavailable, as the route names it. */
  readonly detail?: string
  readonly result?: CodevalancheDesktopCliAutoUpdateApplyResult["kind"]
  readonly code?: string
  /** When this CLI is asked again after "in use" or a busy refusal. */
  readonly retryInMs?: number
}

export type CodevalancheDesktopCliAutoUpdateRunReport = {
  readonly outcome: Exclude<CodevalancheDesktopCliAutoUpdateTickResult["outcome"], "not_due">
  readonly decisions: readonly CodevalancheDesktopCliAutoUpdateDecision[]
}

export const CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_REPORT_MAX_DECISIONS = 8
const CODE = /^[a-z][a-z0-9_]{0,79}$/u
const CLI_ID = /^[a-z][a-z0-9-]{0,31}$/u
const RUN_OUTCOMES: ReadonlySet<string> = new Set(["ran", "disabled", "settings_unavailable", "inventory_unavailable"])
const RESULT_KINDS: ReadonlySet<string> = new Set(["updated", "staged", "busy", "failed"])

/**
 * The run report as the sidecar accepts it: a closed shape of codes and version
 * tokens, at most eight decisions, so a log line can neither grow nor carry text.
 */
export function readCodevalancheDesktopCliAutoUpdateRunReport(value: unknown): CodevalancheDesktopCliAutoUpdateRunReport | null {
  const record = (input: unknown): input is Record<string, unknown> => !!input && typeof input === "object" && !Array.isArray(input)
  const only = (input: Record<string, unknown>, keys: readonly string[]) => Object.keys(input).every((key) => keys.includes(key))
  if (!record(value) || !only(value, ["outcome", "decisions"]) || typeof value.outcome !== "string" || !RUN_OUTCOMES.has(value.outcome)) return null
  if (!Array.isArray(value.decisions) || value.decisions.length > CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_REPORT_MAX_DECISIONS) return null
  const decisions: CodevalancheDesktopCliAutoUpdateDecision[] = []
  for (const row of value.decisions) {
    if (!record(row) || !only(row, ["cliId", "decision", "target", "reason", "detail", "result", "code", "retryInMs"])) return null
    if (typeof row.cliId !== "string" || !CLI_ID.test(row.cliId)) return null
    if (row.decision !== "skipped" && row.decision !== "attempted") return null
    if (row.target !== null && !isCodevalancheDesktopHostCliVersionToken(row.target)) return null
    if (row.reason !== undefined && (typeof row.reason !== "string" || !SKIP_REASONS.has(row.reason))) return null
    if (row.detail !== undefined && (typeof row.detail !== "string" || !CODE.test(row.detail))) return null
    if (row.result !== undefined && (typeof row.result !== "string" || !RESULT_KINDS.has(row.result))) return null
    if (row.code !== undefined && (typeof row.code !== "string" || !CODE.test(row.code))) return null
    if (row.retryInMs !== undefined && (!Number.isSafeInteger(row.retryInMs) || (row.retryInMs as number) < 0 || (row.retryInMs as number) > CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_BACKOFF_MAX_MS)) return null
    if ((row.decision === "skipped") !== (row.reason !== undefined) || (row.decision === "attempted") !== (row.result !== undefined)) return null
    decisions.push(row as CodevalancheDesktopCliAutoUpdateDecision)
  }
  return { outcome: value.outcome as CodevalancheDesktopCliAutoUpdateRunReport["outcome"], decisions }
}

/**
 * What the inventory allows, before anything is asked of the machine: a newer
 * qualified version on an automatic route, recommended by an accepted, current
 * manifest this build can activate; for Claude Code, a newer version on its own
 * release channel. Bundled pins and an expired, missing or unverifiable manifest
 * are never candidates. Every automatic CLI that is not a candidate is named with
 * its reason.
 */
export function selectCodevalancheDesktopCliAutoUpdateCandidates(inventory: CodevalancheDesktopRuntimeInventory): {
  readonly candidates: readonly CodevalancheDesktopCliAutoUpdateCandidate[]
  readonly skipped: readonly Skip[]
} {
  const candidates: CodevalancheDesktopCliAutoUpdateCandidate[] = []
  const skipped: Skip[] = []
  for (const provider of inventory.providers) {
    const cli = provider.cli
    if (!cli) continue
    const cliId = cli.cliId as string
    const target = isCodevalancheDesktopHostCliVersionToken(cli.qualifiedTarget) ? cli.qualifiedTarget : undefined
    const about = target ? { target } : {}
    if (!Object.hasOwn(AUTOMATIC_ROUTES, cliId)) {
      if (cli.installableNewer === true) skipped.push({ cliId, reason: "manual_only", ...about })
      continue
    }
    const automaticId = cliId as CodevalancheDesktopCliAutoUpdateCliId
    const route = cli.updateRoute as { readonly kind?: string; readonly reason?: unknown } | undefined
    if (route?.kind !== AUTOMATIC_ROUTES[automaticId]) {
      const detail = typeof route?.reason === "string" && CODE.test(route.reason) ? { detail: route.reason } : {}
      skipped.push({ cliId, reason: "route_unavailable", ...about, ...detail })
      continue
    }
    if (automaticId === "claude") {
      const update = cli.update
      const latest = update && update.kind !== "unknown" && isCodevalancheDesktopHostCliVersionToken(update.latestVersion) ? update.latestVersion : null
      if (!latest) skipped.push({ cliId, reason: "not_qualified", ...(update?.kind === "unknown" && CODE.test(update.reason) ? { detail: update.reason } : {}) })
      else if (update?.kind === "update_available") candidates.push({ cliId: automaticId, target: latest })
      else skipped.push({ cliId, reason: "up_to_date", target: latest })
      continue
    }
    const recommendation = cli.recommendation
    if (recommendation?.source !== "manifest" || recommendation.status !== "accepted" || recommendation.canActivate !== true || !target) {
      skipped.push({ cliId, reason: "not_qualified", ...about })
      continue
    }
    if (cli.installableNewer !== true) {
      skipped.push({ cliId, reason: "up_to_date", target })
      continue
    }
    candidates.push({ cliId: automaticId, target })
  }
  return { candidates, skipped }
}

const BUSY_CODES = new Set([
  "cli_update_cli_in_use",
  "cli_update_busy",
  "cli_update_in_progress",
  "cli_update_cli_state_unavailable",
  "cli_update_active_state_unknown",
  "cli_update_bridge_unavailable",
  "runtime_pack_busy",
])

/** Maps the Settings doors' answers (bridge update, runtime-pack install) onto the lifecycle's. */
export function readCodevalancheDesktopCliAutoUpdateApplyResult(
  candidate: CodevalancheDesktopCliAutoUpdateCandidate,
  result: { readonly ok: boolean; readonly error: string | null; readonly outcome?: string; readonly afterVersion?: string },
): CodevalancheDesktopCliAutoUpdateApplyResult {
  if (result.ok) {
    if (result.outcome === "pending_restart") return { kind: "staged" }
    return { kind: "updated", version: isCodevalancheDesktopHostCliVersionToken(result.afterVersion) ? result.afterVersion : candidate.target }
  }
  const code = result.error && /^[a-z_]{1,160}$/u.test(result.error) ? result.error : "cli_update_failed"
  return BUSY_CODES.has(code) ? { kind: "busy", code } : { kind: "failed", code }
}

export function createCodevalancheDesktopCliAutoUpdateLifecycle(input: {
  readonly readEnabled: () => Promise<{ readonly ok: boolean; readonly enabled: boolean }>
  readonly readInventory: () => Promise<CodevalancheDesktopRuntimeInventory | null>
  /** True while a run uses the CLI; a throw means its activity cannot be verified. */
  readonly readInUse: (cliId: CodevalancheDesktopCliAutoUpdateCliId) => Promise<boolean>
  readonly apply: (candidate: CodevalancheDesktopCliAutoUpdateCandidate) => Promise<CodevalancheDesktopCliAutoUpdateApplyResult>
  /** The same refresh a Settings click publishes after a successful update. */
  readonly onUpdated?: (update: { readonly cliId: CodevalancheDesktopCliAutoUpdateCliId; readonly version: string }) => void
  /** Every failed attempt, with its streak and next try, for the CLI's Settings row (#151). */
  readonly onFailed?: (failure: CodevalancheDesktopCliAutoUpdateFailure) => void
  /** Each run's decisions, for sidecar.log. A run that has nothing new to say is not reported again. */
  readonly report?: (report: CodevalancheDesktopCliAutoUpdateRunReport) => void
  readonly now?: () => number
  readonly startupDelayMs?: number
  readonly intervalMs?: number
  readonly backoffBaseMs?: number
  readonly backoffMaxMs?: number
  readonly busyWaitBaseMs?: number
}) {
  const now = input.now ?? Date.now
  const startupDelayMs = input.startupDelayMs ?? CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_STARTUP_DELAY_MS
  const intervalMs = input.intervalMs ?? CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS
  const backoffBaseMs = input.backoffBaseMs ?? CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_BACKOFF_BASE_MS
  const backoffMaxMs = input.backoffMaxMs ?? CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_BACKOFF_MAX_MS
  const busyWaitBaseMs = input.busyWaitBaseMs ?? CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_BUSY_WAIT_BASE_MS
  // Startup cache answers are pre-launch evidence; the live read follows within seconds.
  const inventoryRetryMs = Math.min(startupDelayMs, intervalMs)
  let nextDueAtMs = now() + startupDelayMs
  let lastOutcome: CodevalancheDesktopCliAutoUpdateTickResult["outcome"] | null = null
  let lastReport: string | null = null
  let settingsInvalidated = false
  let inFlight: Promise<CodevalancheDesktopCliAutoUpdateTickResult> | null = null
  /** Applied or staged this session, by CLI: never applied twice while the inventory catches up. */
  const applied = new Map<CodevalancheDesktopCliAutoUpdateCliId, string>()
  const failures = new Map<CodevalancheDesktopCliAutoUpdateCliId, { readonly target: string; readonly count: number; readonly retryAtMs: number }>()
  /**
   * "In use", "cannot tell" or a busy refusal is not the version's fault, so it
   * is no failure - but asking again on every run would spin while a long run
   * holds the CLI. The wait grows 2, 4, 8 ... minutes up to the update cadence,
   * and the lifecycle is due again when the earliest wait ends.
   */
  const busyWaits = new Map<CodevalancheDesktopCliAutoUpdateCliId, { readonly count: number; readonly retryAtMs: number }>()

  async function readEnabled(): Promise<boolean | null> {
    settingsInvalidated = false
    const settings = await input.readEnabled().catch(() => ({ ok: false, enabled: false }))
    if (!settings.ok) return null
    return settings.enabled
  }

  function waitAfterBusy(cliId: CodevalancheDesktopCliAutoUpdateCliId): number {
    const count = (busyWaits.get(cliId)?.count ?? 0) + 1
    const waitMs = Math.min(intervalMs, busyWaitBaseMs * 2 ** Math.min(count - 1, 20))
    busyWaits.set(cliId, { count, retryAtMs: now() + waitMs })
    return waitMs
  }

  async function run(): Promise<CodevalancheDesktopCliAutoUpdateTickResult> {
    const startedAtMs = now()
    nextDueAtMs = startedAtMs + intervalMs
    const enabled = await readEnabled()
    if (enabled === null) return { outcome: "settings_unavailable" }
    if (!enabled) return { outcome: "disabled" }
    const inventory = await input.readInventory().catch(() => null)
    if (!inventory || inventory.freshness?.source === "startup_cache") {
      nextDueAtMs = startedAtMs + inventoryRetryMs
      return { outcome: "inventory_unavailable" }
    }
    const selection = selectCodevalancheDesktopCliAutoUpdateCandidates(inventory)
    // A wait belongs to a CLI that still has something to update.
    for (const cliId of busyWaits.keys()) {
      if (!selection.candidates.some((candidate) => candidate.cliId === cliId)) busyWaits.delete(cliId)
    }
    const skipped: Skip[] = [...selection.skipped]
    const decisions: CodevalancheDesktopCliAutoUpdateDecision[] = selection.skipped.map((row) => ({
      cliId: row.cliId, decision: "skipped", target: row.target ?? null, reason: row.reason, ...(row.detail ? { detail: row.detail } : {}),
    }))
    const skip = (cliId: CodevalancheDesktopCliAutoUpdateCliId, target: string, reason: CodevalancheDesktopCliAutoUpdateSkipReason, retryInMs?: number) => {
      skipped.push({ cliId, reason, target })
      decisions.push({ cliId, decision: "skipped", target, reason, ...(retryInMs !== undefined ? { retryInMs } : {}) })
    }
    const attempts: { cliId: CodevalancheDesktopCliAutoUpdateCliId; target: string; result: CodevalancheDesktopCliAutoUpdateApplyResult }[] = []
    for (const candidate of selection.candidates) {
      const { cliId, target } = candidate
      if (applied.get(cliId) === target) { skip(cliId, target, "already_applied"); continue }
      const failure = failures.get(cliId)
      if (failure && failure.target === target && now() < failure.retryAtMs) { skip(cliId, target, "backoff", failure.retryAtMs - now()); continue }
      const busy = busyWaits.get(cliId)
      if (busy && now() < busy.retryAtMs) { skip(cliId, target, "busy_wait", busy.retryAtMs - now()); continue }
      // The toggle can be turned off while an earlier CLI was updating.
      if (settingsInvalidated && (await readEnabled()) !== true) { skip(cliId, target, "disabled"); break }
      const inUse = await input.readInUse(cliId).then((value) => value === true ? "in_use" as const : null, () => "active_state_unknown" as const)
      if (inUse) { skip(cliId, target, inUse, waitAfterBusy(cliId)); continue }
      const result = await input.apply(candidate).catch((): CodevalancheDesktopCliAutoUpdateApplyResult => ({ kind: "failed", code: "cli_update_failed" }))
      attempts.push({ cliId, target, result })
      const attempted = { cliId, decision: "attempted" as const, target, result: result.kind, ...("code" in result ? { code: CODE.test(result.code) ? result.code : "cli_update_failed" } : {}) }
      if (result.kind === "busy") {
        decisions.push({ ...attempted, retryInMs: waitAfterBusy(cliId) })
        continue
      }
      busyWaits.delete(cliId)
      if (result.kind === "failed") {
        const count = failure && failure.target === target ? failure.count + 1 : 1
        const retryInMs = Math.min(backoffMaxMs, backoffBaseMs * 2 ** (count - 1))
        const retryAtMs = now() + retryInMs
        failures.set(cliId, { target, count, retryAtMs })
        decisions.push({ ...attempted, retryInMs })
        try { input.onFailed?.({ cliId, target, code: CODE.test(result.code) ? result.code : "cli_update_failed", count, retryAtMs }) } catch { /* the row is a courtesy; the backoff stands */ }
        continue
      }
      decisions.push(attempted)
      failures.delete(cliId)
      applied.set(cliId, target)
      if (result.kind === "updated") {
        try { input.onUpdated?.({ cliId, version: result.version }) } catch { /* a refresh that throws never undoes an update */ }
      }
    }
    // Due again when the earliest wait ends; a wait that already ended adds nothing.
    for (const wait of busyWaits.values()) if (wait.retryAtMs > now()) nextDueAtMs = Math.min(nextDueAtMs, wait.retryAtMs)
    report({ outcome: "ran", decisions: decisions.slice(0, CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_REPORT_MAX_DECISIONS) })
    return { outcome: "ran", attempts, skipped }
  }

  /**
   * Bounded by construction: a run happens at most once per wait, a report holds
   * at most eight codes-only decisions, and a run that would write exactly what
   * the previous one wrote (an up-to-date CLI every half hour) writes nothing.
   */
  function report(next: CodevalancheDesktopCliAutoUpdateRunReport): void {
    const key = JSON.stringify({ ...next, decisions: next.decisions.map(({ retryInMs: _retry, ...decision }) => decision) })
    if (key === lastReport) return
    lastReport = key
    try { input.report?.(next) } catch { /* a log that fails never stops an update */ }
  }

  return {
    /** Cheap when nothing is due: no read, no request. Overlapping ticks share the run in flight. */
    tick(): Promise<CodevalancheDesktopCliAutoUpdateTickResult> {
      if (inFlight) return inFlight
      if (now() < nextDueAtMs) return Promise.resolve({ outcome: "not_due" })
      const operation: Promise<CodevalancheDesktopCliAutoUpdateTickResult> = run()
        .then((result) => {
          lastOutcome = result.outcome
          if (result.outcome !== "ran" && result.outcome !== "not_due") report({ outcome: result.outcome, decisions: [] })
          return result
        })
        .finally(() => { if (inFlight === operation) inFlight = null })
      inFlight = operation
      return operation
    },
    /**
     * Settings changed. A run in flight re-reads the toggle before its next CLI;
     * turning it on runs without waiting for the interval. Any other settings
     * change costs nothing.
     */
    invalidateSettings(): void {
      settingsInvalidated = true
      if (lastOutcome === "disabled" || lastOutcome === "settings_unavailable") nextDueAtMs = Math.min(nextDueAtMs, now())
    },
  }
}
