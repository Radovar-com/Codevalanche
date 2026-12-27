/**
 * useCodevalancheDesktopUsageLimitWarning.ts
 *
 * The stateful half of the composer usage-limit banner. Owns exactly three
 * things — WHEN to re-read the usage route, the derived warning for the
 * selected model, and the dismissal side effect — and none of the deriving
 * logic, which lives pure in codevalancheDesktopUsageLimitWarning.ts.
 *
 * Re-read moments, each one a moment the store can actually have changed:
 *   - mount, and every change of the selected model's subscription driver
 *     (a driver the catalog bills per token is never fetched for);
 *   - the end of a run (the stream collectors write the store on the terminal
 *     result, so run-end is the earliest moment a new signal can exist).
 *
 * While a warning or reached flag is showing, the shared minute clock
 * updates the view as the reported reset approaches and passes.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { getSharedClock } from "../../../../lib/ui/sharedClock.ts"
import { useCodevalancheLocalization } from "../../../../lib/localization/codevalancheLocalizationRuntime.ts"
import { describeContextPopoverLimitReset } from "../contextWindowPopoverModel.ts"

import { classifyCodevalancheModelSelection } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { resolveCodevalancheDesktopAiProviderBillingMode } from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { readCodevalancheLimitsUsageAnswer } from "../../../../lib/desktop/limits/index.ts"
import { raiseCodevalancheLimitsNotices } from "./codevalancheLimitsNotices.ts"
import { subscribeCodevalancheDesktopProviderRuntimeChanged } from "../../settings/_components/codevalancheDesktopProviderRuntimeEvents.ts"
import { runAfterCodevalancheStudioBootAdmission } from "../../../../lib/ui/codevalancheStudioBackgroundReads.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import {
  type UsageLimitSelection,
  type UsageLimitSnapshot,
  usageDismissalScope,
  deriveCodevalancheStudioProviderUsageLimitFlags,
  deriveCodevalancheStudioUsageLimitWarning,
  readCodevalancheStudioUsageLimitWarningDismissedWindowKeys,
  writeCodevalancheStudioUsageLimitWarningDismissal,
  type CodevalancheStudioProviderUsageLimitFlag,
  type CodevalancheStudioUsageLimitWarningView,
} from "./codevalancheDesktopUsageLimitWarning.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const USAGE_LIMIT_WARNING_REFRESH_TICK_MS = 60_000

export type CodevalancheDesktopUsageLimitWarningHandle = {
  warning: CodevalancheStudioUsageLimitWarningView | null
  dismiss: () => void
  /**
   * Standing per-provider reached flags for the model picker. Unlike the
   * banner these ignore dismissal — dismissing the card silences the card,
   * not the fact that the provider cannot run right now.
   */
  limitFlags: Readonly<Record<string, CodevalancheStudioProviderUsageLimitFlag>>
}

export function useCodevalancheDesktopUsageLimitWarning(input: UsageLimitSelection & {
  selectedModelId: string
  isRunningAgent: boolean
  fetchImpl?: typeof fetch
}): CodevalancheDesktopUsageLimitWarningHandle {
  const { selectedModelId, selectedConnectionId, catalog, targets, isRunningAgent, fetchImpl } = input
  const { translator, presentation } = useCodevalancheLocalization()
  const formatReset = useCallback(
    (resetsAtUnixSeconds: number | null, nowMs: number) => describeContextPopoverLimitReset(resetsAtUnixSeconds, nowMs, translator.t, presentation),
    [translator.locale, translator.pseudo, presentation.locale, presentation.timeFormat, presentation.timeZone],
  )
  const translatorRef = useRef(translator)
  const presentationRef = useRef(presentation)
  translatorRef.current = translator
  presentationRef.current = presentation
  const [usage, setUsage] = useState<UsageLimitSnapshot | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [dismissalVersion, setDismissalVersion] = useState(0)
  const [runEndCount, setRunEndCount] = useState(0)
  const wasRunningRef = useRef(isRunningAgent)

  useEffect(() => {
    if (typeof window === "undefined") return
    return subscribeCodevalancheDesktopProviderRuntimeChanged(() => {
      setUsage(null)
      setRunEndCount(count => count + 1)
    })
  }, [])

  const selection = classifyCodevalancheModelSelection(selectedModelId)
  const subscriptionDriverId =
    selection.kind === "qualified" &&
    resolveCodevalancheDesktopAiProviderBillingMode(selection.driverId) === "subscription"
      ? selection.driverId
      : null

  // Run-end is a store-write moment; count the true->false edges so the fetch
  // effect below re-runs exactly once per finished run.
  useEffect(() => {
    if (wasRunningRef.current && !isRunningAgent) {
      setRunEndCount((count) => count + 1)
    }
    wasRunningRef.current = isRunningAgent
  }, [isRunningAgent])

  useEffect(() => {
    // Fetched even when the SELECTED model is not subscription-billed: the
    // model picker's standing reached-flags describe providers the user might
    // switch TO, so the snapshot must exist before a subscription model is
    // selected. One cheap local read per mount/driver-change/run-end.
    if (!fetchImpl && typeof globalThis.fetch !== "function") return
    const resolvedFetch = fetchImpl ?? codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
    let cancelled = false
    // AFTER THE FIRST PROMPT IS ADMISSIBLE, never inside the boot's first wave.
    // On the installed 0.2.7778 this read started at 705-768 ms and held one of
    // the WebView's six connections until 887-1755 ms, in front of the
    // permission request that makes the composer usable. Nothing before the
    // first prompt reads its answer: the banner appears only for an account at
    // or near its limit, and a send is not gated on it. Outside a booting Studio
    // the barrier is open and this reads at once, exactly as before; what the
    // banner shows once the answer lands is unchanged.
    const waiting = new AbortController()
    void (async () => {
      try {
        const response = await runAfterCodevalancheStudioBootAdmission(
          () => resolvedFetch(codevalancheRoutePath("/api/codevalanche-desktop/usage"), { signal: waiting.signal }),
          waiting.signal,
        )
        if (!response.ok) return
        const body = readCodevalancheLimitsUsageAnswer(await response.json())
        if (cancelled || !body) return
        setUsage({ providers: body.providers ?? {}, connections: body.connections, defaultSourceBindings: body.defaultSourceBindings })
        setNowMs(Date.now())
        // Astra 85: the same answer feeds the one-time limits notices.
        raiseCodevalancheLimitsNotices({
          answer: body,
          nowMs: Date.now(),
          translator: translatorRef.current,
          presentation: presentationRef.current,
        })
      } catch {
        // A failed read never surfaces as a false warning; the last derived
        // state simply stands until a read succeeds. A read abandoned while it
        // waited for the boot lands here too, and is simply never issued.
        return
      }
    })()
    return () => {
      cancelled = true
      waiting.abort()
    }
  }, [subscriptionDriverId, selectedConnectionId, runEndCount, fetchImpl])

  const warning = useMemo(() => {
    if (!subscriptionDriverId || !usage) return null
    return deriveCodevalancheStudioUsageLimitWarning({
      ...usage, selectedModelId, selectedConnectionId, catalog, targets,
      dismissedWindowKeys: readCodevalancheStudioUsageLimitWarningDismissedWindowKeys(nowMs),
      nowMs,
      formatReset,
      translator,
    })
    // dismissalVersion re-reads storage after a dismiss; it has no other input.
  }, [subscriptionDriverId, usage, selectedModelId, selectedConnectionId, catalog, targets, nowMs, dismissalVersion, formatReset, translator])

  const limitFlags = useMemo(
    () => deriveCodevalancheStudioProviderUsageLimitFlags({ providers: null, ...usage, selectedModelId, selectedConnectionId, catalog, targets, nowMs, formatReset }),
    [usage, selectedModelId, selectedConnectionId, catalog, targets, nowMs, formatReset],
  )
  const showLimitTime = warning !== null || Object.keys(limitFlags).length > 0
  useEffect(() => {
    if (!showLimitTime) return
    return getSharedClock(USAGE_LIMIT_WARNING_REFRESH_TICK_MS).subscribe(setNowMs)
  }, [showLimitTime])

  const dismiss = useCallback(() => {
    if (!warning) return
    const dismissedAt = Date.now()
    writeCodevalancheStudioUsageLimitWarningDismissal(
      {
        providerId: usageDismissalScope(warning.providerId, selectedConnectionId),
        rateLimitType: readWindowKeyRateLimitType(warning.windowKey),
        resetsAtUnixSeconds: readWindowKeyResetsAt(warning.windowKey),
      },
      dismissedAt,
    )
    setNowMs(dismissedAt)
    setDismissalVersion((version) => version + 1)
  }, [warning, selectedConnectionId])

  return { warning, dismiss, limitFlags }
}

// The window key is the serialised [providerId, rateLimitType, resetsAt]
// triple. Reading the two non-provider fields back out of the key keeps the
// dismissal write bound to EXACTLY the window the rendered warning described,
// rather than to whatever the store says at dismiss time.
function readWindowKeyRateLimitType(windowKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(windowKey)
    if (!Array.isArray(parsed)) return null
    return typeof parsed[1] === "string" ? parsed[1] : null
  } catch {
    return null
  }
}

function readWindowKeyResetsAt(windowKey: string): number | null {
  try {
    const parsed: unknown = JSON.parse(windowKey)
    if (!Array.isArray(parsed)) return null
    return typeof parsed[2] === "number" && Number.isFinite(parsed[2]) ? parsed[2] : null
  } catch {
    return null
  }
}
