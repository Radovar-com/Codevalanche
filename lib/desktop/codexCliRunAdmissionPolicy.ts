import type { CodevalancheAgentProviderRequest } from "../agent/codevalancheAgentPlatformKernel.ts"
import {
  CODEVALANCHE_DESKTOP_CODEX_MODEL_LIST_MAX_PAGES,
  readCodevalancheDesktopCodexModelListPage,
} from "./codevalancheDesktopCodexCliAppServerContract.ts"
import type { CodevalancheDesktopCodexCliAppServerSession } from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import type { CodevalancheCodexLocalCacheAuthority } from "./local-models/codexCliLocalEngineHome.ts"
import { getActiveSessionContext } from "../codevalanche/session/SessionContext.ts"
import { readCodevalancheDesktopCodexQuotaPreflight } from "./limits/codevalancheDesktopCodexCliQuota.ts"
import { resolveCodevalancheDesktopRateLimitWindowName } from "./limits/codevalancheDesktopRateLimitFreshness.ts"
import { buildCodevalancheDesktopUsageConnectionKey, type CodevalancheDesktopProviderUsageWindow } from "./codevalancheDesktopUsageStore.ts"
import { readCodevalancheDesktopUsageSnapshotForCurrentCredentials, resolveCodevalancheDesktopUsageCredentialFingerprints } from "./codevalancheDesktopUsageCredentialBinding.ts"

type CodexCliReasoningEffort = string



/**
 * The DRIVER-LOCAL tag for a Codevalanche-SERVED local selection, byte-for-byte.
 *
 * Only `creator-local:<tag>` resolves. `lmstudio` and `openai-compatible-local`
 * name OTHER servers, and Codex's registry row declares `creator-local` alone,
 * so admitting them would point the harness at Codevalanche's facade with a
 * model id the facade does not serve.
 */
export function normalizeCodevalancheServedLocalCodexModelTag(
  selectedModelId: string | undefined,
): string | null {
  const trimmed = (selectedModelId || "").trim()
  const prefix = "creator-local:"
  if (!trimmed.startsWith(prefix)) return null
  const tag = trimmed.slice(prefix.length).trim()
  return tag.length > 0 ? tag : null
}


export function normalizeReasoningEffort(value: unknown): CodexCliReasoningEffort | null {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && value === value.trim()
    ? value
    : null
}


export async function resolveExactNativeModelCapability(
  session: CodevalancheDesktopCodexCliAppServerSession,
  model: string,
  startupPhaseTimeoutMs: number,
) {
  let cursor: string | null = null
  for (let pageIndex = 0; pageIndex < CODEVALANCHE_DESKTOP_CODEX_MODEL_LIST_MAX_PAGES; pageIndex += 1) {
    const page = readCodevalancheDesktopCodexModelListPage(await session.request("model/list", {
      limit: 100,
      ...(cursor ? { cursor } : {}),
    }, startupPhaseTimeoutMs, "session", "model_discovery"))
    const match = page.entries.find((entry) => entry.id === model || entry.id === `codex:${model}`)
    if (match) return match
    if (!page.nextCursor) return null
    cursor = page.nextCursor
  }
  throw new Error("codex_cli_model_catalog_page_limit")
}


export function resolveCodexLocalCacheAuthority(
  request: CodevalancheAgentProviderRequest,
  connectionId: string,
): CodevalancheCodexLocalCacheAuthority | null {
  const active = getActiveSessionContext()
  const policySession = request.policyContext?.session
  const tenantId = active?.claims.tenantId.trim() || ""
  const userId = active?.claims.userId.trim() || ""
  const identitySource = active?.claims.source.trim() || ""
  const identityProvider = active?.claims.provider.trim() || ""
  const idpSessionId = active?.claims.idpSessionId?.trim() || ""
  const policySessionId = policySession?.id?.trim() || ""
  const accountId = policySession?.accountId?.trim() || ""
  const exactConnectionId = connectionId.trim()
  if (
    policySession?.signedIn !== true
    || !tenantId
    || !userId
    || !identitySource
    || !identityProvider
    || (!idpSessionId && !policySessionId)
    || !accountId
    || !exactConnectionId
  ) return null
  return {
    tenantId,
    userId,
    identitySource,
    identityProvider,
    sessionId: JSON.stringify([idpSessionId || null, policySessionId || null]),
    accountId,
    connectionId: exactConnectionId,
  }
}


/**
 * The standing Codex quota reading for this account, or "allowed" whenever it
 * cannot be established. Every failure mode here - no store, unreadable store,
 * unparseable row - is an ABSENCE of evidence, never evidence of a limit.
 */
export function readCodexQuotaPreflight(env: Record<string, string | undefined>, connectionId: string | null) {
  try {
    const snapshot = readCodevalancheDesktopUsageSnapshotForCurrentCredentials(env)
    const exactKey = connectionId ? buildCodevalancheDesktopUsageConnectionKey("codex", connectionId) : null
    const expected = exactKey ? resolveCodevalancheDesktopUsageCredentialFingerprints(env) : null
    // The default account's provider row predates its composite row. Its
    // current credential fingerprint proves the exact selected connection is
    // the default; a named connection never inherits the default's quota.
    const usageEntry = exactKey
      ? snapshot[exactKey] ?? (expected?.[exactKey] && expected[exactKey] === expected.codex ? snapshot.codex : null)
      : snapshot.codex
    return readCodevalancheDesktopCodexQuotaPreflight({
      usageEntry,
      connectionId,
      nowMs: Date.now(),
    })
  } catch {
    return { exhausted: false, resetsAtUnixSeconds: null, windowName: null } as const
  }
}


/**
 * F2 (lot E, E4): when the paused run may try again. The LATEST reset among the
 * exhausted windows this turn saw binds (requests pass again only when every
 * window has headroom — the rule `readExhaustedCodexWindow` applies); without
 * one, the account's standing reading, freshness-gated. Null when nobody said.
 */
export function resolveCodexUsageLimitReset(
  observed: readonly CodevalancheDesktopProviderUsageWindow[],
  env: Record<string, string | undefined>,
  connectionId: string | null,
): { readonly resetsAtUnixSeconds: number; readonly windowName: string | null } | null {
  let bound: { resetsAtUnixSeconds: number; windowName: string | null } | null = null
  for (const window of observed) {
    if (window.usedPercent === null || window.usedPercent < 100 || window.resetsAt === null) continue
    if (bound && window.resetsAt <= bound.resetsAtUnixSeconds) continue
    bound = {
      resetsAtUnixSeconds: window.resetsAt,
      windowName: resolveCodevalancheDesktopRateLimitWindowName({ windowName: window.windowName, windowMinutes: window.windowMinutes }),
    }
  }
  if (bound) return bound
  const standing = readCodexQuotaPreflight(env, connectionId)
  return standing.exhausted && standing.resetsAtUnixSeconds !== null
    ? { resetsAtUnixSeconds: standing.resetsAtUnixSeconds, windowName: resolveCodevalancheDesktopRateLimitWindowName({ windowName: standing.windowName }) }
    : null
}
