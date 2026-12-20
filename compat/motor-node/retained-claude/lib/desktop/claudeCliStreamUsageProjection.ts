import { getEnvironment } from "../../../../../lib/config/environment.ts"
import { resolveCodevalancheDesktopClaudeCredentialsPath } from "./codevalancheDesktopClaudeCliAuth.ts"
import { readCodevalancheDesktopClaudeCliUsageCredentialFingerprint } from "./codevalancheDesktopClaudeCliAuthVerification.ts"
import type { CodevalancheDesktopProviderUsageWindow } from "../../../../../lib/desktop/codevalancheDesktopUsageStore.ts"

export type ClaudeCliRateLimit = {
  isUsingOverage?: boolean
  overageStatus?: string
  overageResetsAt?: number
  status?: string
  rateLimitType?: string
  resetsAt?: number
}

export type ClaudeCliUsageTelemetry = {
  /**
   * WHO counted these tokens. `provider_reported` means engine-control's own
   * `usage.codevalanche` accounting for the turn it served (W3-F5);
   * `worker_reported` means the harness's aggregate. The ledger records it
   * verbatim, so a row never has to be guessed at later.
   */
  provenance: "worker_reported" | "provider_reported"
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cacheCreationInputTokens: number | null
  cacheReadInputTokens: number | null
  reasoningOutputTokens: number | null
  providerRequestId: string | null
  durationMs: number | null
  durationApiMs: number | null
  ttftMs: number | null
  ttftStreamMs: number | null
  timeToRequestMs: number | null
  timeToRequestFromSpawnMs: number | null
  numTurns: number | null
  stopReason: string | null
  warmSpareClaimed: boolean | null
}

/**
 * Names the credential this run authenticated with, for the usage row only.
 *
 * Resolving the path is itself allowed to fail (a host with no home directory,
 * a malformed CLAUDE_CONFIG_DIR), and this is called from inside a live turn -
 * so the whole resolution is total. No fingerprint means "cannot prove whose
 * quota this is", which the store reads as unproven, never as agreement.
 */
export function readClaudeCliUsageCredentialFingerprint(
  env: Record<string, string | undefined> = getEnvironment(),
): string | null {
  try {
    return readCodevalancheDesktopClaudeCliUsageCredentialFingerprint(
      resolveCodevalancheDesktopClaudeCredentialsPath(env),
    )
  } catch {
    return null
  }
}

export type ClaudeCliStreamIdentityFailure = Readonly<{
  code:
    | "claude_cli_stream_identity_required"
    | "claude_cli_executed_model_mismatch"
    | "claude_cli_session_id_mismatch"
  message: string
}>

/**
 * The FINAL request's logical prompt: fresh input + cache reads + cache writes.
 * When the wire itemizes `iterations`, the last one is the request the turn
 * ended on — the retained context. A `result`'s top-level fields are the SUM of
 * every request of its turn (Claude Code 2.1.281 adds each request's usage at
 * its `message_stop`), so they are the context only for a turn of one request;
 * one request's own usage (`mergeClaudeCliRequestUsage`) is always its prompt.
 * Absent cache fields on a wire that otherwise reported usage mean "none", not
 * "unknown"; a malformed or negative input count means the whole reading is
 * refused.
 */
export function readClaudeCliRetainedContextTokens(usage: Record<string, unknown> | null): number | null {
  if (!usage) return null
  const iterations = usage.iterations
  const source = Array.isArray(iterations) && iterations.length > 0
    && iterations[iterations.length - 1]
    && typeof iterations[iterations.length - 1] === "object"
    && !Array.isArray(iterations[iterations.length - 1])
    ? iterations[iterations.length - 1] as Record<string, unknown>
    : usage
  const input = source.input_tokens
  if (!Number.isSafeInteger(input) || (input as number) < 0) return null
  const readTokens = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0
  return (input as number)
    + readTokens(source.cache_read_input_tokens)
    + readTokens(source.cache_creation_input_tokens)
}

/**
 * F5: one request's usage as Claude Code itself merges its stream events
 * (2.1.281 `Vde`): the `message_start` usage, where each positive input-side
 * count a later `message_delta` reports replaces the earlier one.
 */
export function mergeClaudeCliRequestUsage(
  previous: Record<string, unknown> | null,
  next: Record<string, unknown>,
): Record<string, unknown> {
  if (!previous) return { ...next }
  const merged = { ...previous }
  for (const field of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
    if (Number.isSafeInteger(next[field]) && (next[field] as number) > 0) merged[field] = next[field]
  }
  return merged
}

/**
 * #52 (owner, 11 Oct 2026): the window AND the output ceiling the wire reported
 * (`modelUsage[*].contextWindow` / `.maxOutputTokens`) for the model that held
 * the turn's context, chosen exactly as above. An unreadable output ceiling is
 * an unknown one (null); it never hides the window.
 */
export function readClaudeCliReportedModelLimits(
  modelUsage: unknown,
  executedModelId: string | null,
): { contextWindow: number; maxOutputTokens: number | null } | null {
  if (!modelUsage || typeof modelUsage !== "object" || Array.isArray(modelUsage)) return null
  const entries: { key: string; canonical: string | null; window: number; maxOutputTokens: number | null; weight: number }[] = []
  for (const [key, value] of Object.entries(modelUsage as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const row = value as Record<string, unknown>
    const window = row.contextWindow
    if (!Number.isSafeInteger(window) || (window as number) <= 0) continue
    const weight = ["inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"]
      .reduce((total, field) => {
        const count = row[field]
        return total + (Number.isSafeInteger(count) && (count as number) > 0 ? count as number : 0)
      }, 0)
    entries.push({
      key,
      canonical: typeof row.canonicalModel === "string" ? row.canonicalModel : null,
      window: window as number,
      maxOutputTokens: Number.isSafeInteger(row.maxOutputTokens) && (row.maxOutputTokens as number) > 0 ? row.maxOutputTokens as number : null,
      weight,
    })
  }
  if (entries.length === 0) return null
  const executed = (executedModelId || "").trim()
  const matched = executed
    ? entries.find((entry) =>
        entry.canonical === executed || entry.key === executed || entry.key.startsWith(`${executed}[`))
    : undefined
  const chosen = matched ?? entries.reduce((best, entry) => entry.weight > best.weight ? entry : best)
  return { contextWindow: chosen.window, maxOutputTokens: chosen.maxOutputTokens }
}

/**
 * Every rolling window the CLI's `rate_limit_event` reported, in the usage
 * store's shape. The wire has been observed keying windows by name
 * (`rate_limits: { five_hour: {...}, weekly: {...} }`) and listing them
 * (`rate_limits: [{ limitName, usedPercent, resetsAt }]`); both are read.
 * A window that reported neither a percentage nor a reset says nothing and is
 * dropped — absent must stay absent, never rendered as 0% or "fresh".
 *
 * Moved with normalizeClaudeRateLimit from claudeCliStreamCollector.ts (size
 * ratchet, 9 Oct 2026); behaviour unchanged.
 */
export function parseClaudeRateLimitWindows(
  info: Record<string, unknown>,
): CodevalancheDesktopProviderUsageWindow[] {
  const unified = info.unifiedWindows && typeof info.unifiedWindows === "object" && !Array.isArray(info.unifiedWindows)
    ? info.unifiedWindows as Record<string, unknown> : null
  const raw = unified ?? info.rate_limits ?? info.rateLimits
  const slots: { name: string | null; row: Record<string, unknown> }[] = []
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        slots.push({ name: null, row: entry as Record<string, unknown> })
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        slots.push({ name: key, row: entry as Record<string, unknown> })
      }
    }
  }
  // APP-17: a frame with no per-window map still names ONE window and may
  // carry its fraction used (`utilization`, 0-1) beside `rateLimitType` and
  // `resetsAt`. That window is read as the frame states it; without
  // `utilization` it stays a reset-only window and no percentage is invented.
  const flat = slots.length === 0 && raw === undefined
    && typeof info.rateLimitType === "string" && info.rateLimitType.trim()
    && typeof info.utilization === "number" && Number.isFinite(info.utilization)
    && info.utilization >= 0 && info.utilization <= 1
  if (flat) {
    const name = (info.rateLimitType as string).trim()
    const resetsAt = typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) && info.resetsAt > 0
      ? info.resetsAt > 1e12 ? Math.round(info.resetsAt / 1000) : Math.round(info.resetsAt)
      : null
    return [{
      windowName: name,
      windowMinutes: name === "five_hour" ? 300 : name === "seven_day" ? 10080 : null,
      resetsAt,
      usedPercent: (info.utilization as number) * 100,
      observedAt: Date.now(),
    }]
  }
  const readNumber = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null
  const readResetsAtSeconds = (row: Record<string, unknown>): number | null => {
    const value = row.resets_at ?? row.resetsAt ?? row.resetAt
    if (typeof value === "string" && value) {
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? Math.round(parsed / 1000) : null
    }
    const numeric = readNumber(value)
    if (numeric === null || numeric <= 0) return null
    return numeric > 1e12 ? Math.round(numeric / 1000) : Math.round(numeric)
  }
  const windows: CodevalancheDesktopProviderUsageWindow[] = []
  for (const { name, row } of slots) {
    const windowName = (() => {
      const named = row.limitName ?? row.limit_name ?? row.windowName ?? row.window_name ?? row.name
      if (typeof named === "string" && named.trim()) return named.trim()
      return name
    })()
    const utilization = readNumber(row.utilization)
    const usedPercent = unified
      ? utilization !== null && utilization >= 0 && utilization <= 1 ? utilization * 100 : null
      : readNumber(row.usedPercent ?? row.used_percent ?? row.utilization)
    const resetsAt = readResetsAtSeconds(row)
    if (usedPercent === null && resetsAt === null) continue
    windows.push({
      windowName,
      windowMinutes: unified
        ? windowName === "five_hour" ? 300 : windowName === "seven_day" ? 10080 : null
        : readNumber(row.windowMinutes ?? row.window_minutes),
      resetsAt,
      usedPercent,
      observedAt: Date.now(),
    })
  }
  return windows
}

export function normalizeClaudeRateLimit(value: Record<string, unknown>): ClaudeCliRateLimit {
  return {
    status: typeof value.status === "string" ? value.status : undefined,
    rateLimitType: typeof value.rateLimitType === "string" ? value.rateLimitType : undefined,
    resetsAt: typeof value.resetsAt === "number" ? value.resetsAt : undefined,
    isUsingOverage: typeof value.isUsingOverage === "boolean" ? value.isUsingOverage : undefined,
    overageStatus: typeof value.overageStatus === "string" ? value.overageStatus : undefined,
    overageResetsAt: typeof value.overageResetsAt === "number" && Number.isFinite(value.overageResetsAt) ? value.overageResetsAt : undefined,
  }
}
