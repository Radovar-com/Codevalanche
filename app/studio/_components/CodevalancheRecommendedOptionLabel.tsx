"use client"

import { StatusPill } from "@/components/ui/status"
import { readCodevalancheRecommendedOption } from "@/lib/agent/codevalancheRecommendedOption"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/** An option's words and, on the one the agent recommends, the mark. `recommended` is set where the asker says it on its own (the Coordinator). */
export function CodevalancheRecommendedOptionLabel({ label, recommended }: { label: string; recommended?: boolean }) {
  const option = recommended === undefined ? readCodevalancheRecommendedOption(label) : { label, recommended }
  if (!option.recommended) return option.label
  return <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1">
    <span className="min-w-0">{option.label}</span>
    <StatusPill tone="accent" dot={false} data-testid="option-recommended">{studioT("studio.decisions.recommended")}</StatusPill>
  </span>
}
