"use client"
import { useEffect, useState } from "react"
import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { readCodevalancheDesktopUsageProviders } from "./containers/codevalancheDesktopRateLimitNotice.ts"
import { deriveCodevalancheStudioProviderUsageLimitFlags } from "./containers/codevalancheDesktopUsageLimitWarning.ts"
import { describeContextPopoverLimitReset } from "./contextWindowPopoverModel.ts"

type Translate = Parameters<typeof describeContextPopoverLimitReset>[2]

/**
 * When an agent paused at its AI's usage limit goes on: the provider's own reset
 * time, read from the same usage answer as the composer's limit banner ("Resets
 * Thu 8:11 AM"). Null when that provider reports none: the line then says no
 * time, never an invented one. Read only while the agent waits for the limit.
 */
export function useCodevalancheAgentLimitReset(input: {
  assignmentId: string | null
  modelId: string | null | undefined
  enabled: boolean
  translate: Translate
}): string | null {
  const { assignmentId, enabled } = input
  const [snapshot, setSnapshot] = useState<{ assignmentId: string; providers: Record<string, unknown> } | null>(null)
  useEffect(() => {
    if (!enabled || !assignmentId) return
    const controller = new AbortController()
    void readCodevalancheDesktopUsageProviders({ signal: controller.signal }).then(providers => {
      if (providers && !controller.signal.aborted) setSnapshot({ assignmentId, providers })
    })
    return () => controller.abort()
  }, [assignmentId, enabled])
  if (!enabled || !snapshot || snapshot.assignmentId !== assignmentId || !input.modelId) return null
  const selection = classifyCodevalancheModelSelection(input.modelId)
  if (selection.kind !== "qualified") return null
  const nowMs = Date.now()
  const flags = deriveCodevalancheStudioProviderUsageLimitFlags({ providers: snapshot.providers, nowMs,
    formatReset: (seconds, now) => describeContextPopoverLimitReset(seconds, now, input.translate) })
  return flags[selection.driverId]?.resetText ?? null
}
