"use client"

import { Warning, Check, Minus, Slash as SlashIcon, X } from "@/components/ui/icons"
import { Spinner } from "@/app/_components/Spinner"

import { cn } from "@/lib/utils"
import {
  resolveCodevalancheOnboardingStatePresentation,
  type CodevalancheOnboardingStateIcon,
} from "@/lib/desktop/onboarding/codevalancheOnboardingPresentation"
import type { CodevalancheOnboardingCheckState } from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"

/**
 * The state pill. Word first, shape second, colour third — in that order of
 * importance, which is why the word is never `sr-only` and the icon is always
 * `aria-hidden`: the icon repeats what the text already says, so announcing it
 * would double every row.
 *
 * The spinner is the one animated element in the flow that keeps spinning under
 * reduced motion... it does not, in fact: the global reduced-motion guard in
 * `globals.css` neutralizes it, and the word "Checking" carries the state on its
 * own. That is the intended behaviour, not an oversight — a state whose only
 * signal is a rotation is unreadable to anyone who has asked for less of it.
 */
const ICONS: Record<Exclude<CodevalancheOnboardingStateIcon, "spinner">, typeof Check> = {
  check: Check,
  alert: Warning,
  minus: Minus,
  slash: SlashIcon,
  x: X,
}

export function CodevalancheOnboardingStateBadge(input: {
  readonly state: CodevalancheOnboardingCheckState
  readonly className?: string
}) {
  const presentation = resolveCodevalancheOnboardingStatePresentation(input.state)
  const Icon = presentation.icon === "spinner" ? null : ICONS[presentation.icon]
  return (
    <span
      key={input.state}
      data-testid={`codevalanche-onboarding-state-${input.state}`}
      data-onboarding-state={input.state}
      className={cn(
        "inline-flex h-[var(--cv-control-sm)] shrink-0 items-center gap-1 rounded-full px-2 text-platform-caption font-medium",
        presentation.toneClass,
        input.className,
      )}
    >
      {Icon ? <Icon aria-hidden className="size-[var(--cv-icon)]" /> : <Spinner size="sm" aria-hidden />}
      <span className="cv-value cv-value-proportional">{settingsT(presentation.labelKey)}</span>
    </span>
  )
}
