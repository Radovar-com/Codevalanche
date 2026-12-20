"use client"

import type { ReactNode } from "react"

import { cn } from "@/lib/utils"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import type { CodevalancheOnboardingCheck } from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import {
  CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS,
  describeCodevalancheOnboardingCheckForScreenReader,
  resolveCodevalancheOnboardingStatePresentation,
} from "@/lib/desktop/onboarding/codevalancheOnboardingPresentation"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"

import { CodevalancheOnboardingStateBadge } from "./CodevalancheOnboardingStateBadge"

/**
 * One live check, rendered the same way in the walk, the compact checklist and
 * the Setup Guide — so a state a user learns to read in one place reads
 * identically in the other two.
 *
 * THE `evidenceLine` IS THE POINT OF THE ROW. Everything above it is Codevalanche's
 * account of the situation; that line is the measurement it is based on — the
 * probed version, the compared byte counts, the decided path. It is rendered in
 * a monospace face precisely because it is a quotation of machine state rather
 * than prose, and it is what lets a sceptical user check the claim against
 * their own machine instead of taking the headline on trust.
 *
 * ANNOUNCEMENT. The whole row is one `role="status"` region with an ordered
 * sentence in `aria-label`, rather than four adjacent text nodes read in DOM
 * order. `aria-live` is attached only for the states the presentation table
 * marks as worth interrupting for: a `checking` row that announced itself would
 * cut across whatever the user was reading to tell them nothing yet.
 */
export function CodevalancheOnboardingCheckRow(input: {
  readonly check: CodevalancheOnboardingCheck
  readonly compact?: boolean
  /**
   * `row` is the Settings shape (owner, 14 Nov 2026: the Setup Guide page
   * follows the Settings layout, it does not bring its own): no surface of its
   * own, the label and one line on the left, the state and at most one action
   * on the right. The card and the dividers belong to the group it sits in.
   */
  readonly variant?: "card" | "row"
  readonly action?: ReactNode
  readonly className?: string
}) {
  const presentation = resolveCodevalancheOnboardingStatePresentation(input.check.state)
  // Q56: every row opens with the plain name of what it checks.
  const stepTitle = settingsT(CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS[input.check.stepId])
  if (input.variant === "row") {
    return (
      <div
        data-testid={`codevalanche-onboarding-check-${input.check.stepId}`}
        data-variant="row"
        className={cn("flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3", input.className)}
      >
        <div
          role="status"
          aria-live={presentation.announce ? "polite" : "off"}
          aria-label={describeCodevalancheOnboardingCheckForScreenReader(input.check, {
            stepTitle,
            stateLabel: settingsT(presentation.labelKey),
          })}
          className="flex min-w-0 flex-1 items-center justify-between gap-3"
        >
          <div aria-hidden className="min-w-0">
            <p
              data-testid={`codevalanche-onboarding-check-title-${input.check.stepId}`}
              className={SETTINGS_ROW_LABEL_CLASS}
            >
              {stepTitle}
            </p>
            <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{input.check.headline}</p>
            {!input.compact && input.check.evidenceLine ? (
              <p
                data-testid={`codevalanche-onboarding-evidence-${input.check.stepId}`}
                className="mt-1 max-w-md truncate font-mono text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]"
                title={input.check.evidenceLine}
              >
                {input.check.evidenceLine}
              </p>
            ) : null}
          </div>
          <CodevalancheOnboardingStateBadge state={input.check.state} />
        </div>
        {input.action}
      </div>
    )
  }
  return (
    <div
      data-testid={`codevalanche-onboarding-check-${input.check.stepId}`}
      role="status"
      aria-live={presentation.announce ? "polite" : "off"}
      aria-label={describeCodevalancheOnboardingCheckForScreenReader(input.check, {
        stepTitle,
        stateLabel: settingsT(presentation.labelKey),
      })}
      className={cn(
        "min-w-0 rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-4",
        input.className,
      )}
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div aria-hidden className="min-w-0">
          <p
            data-testid={`codevalanche-onboarding-check-title-${input.check.stepId}`}
            className="text-platform-label font-semibold text-[var(--cv-fg)]"
          >
            {stepTitle}
          </p>
          <p className="mt-1 text-platform-caption text-[var(--cv-fg-secondary)]">
            {input.check.headline}
          </p>
        </div>
        <CodevalancheOnboardingStateBadge state={input.check.state} />
      </div>
      {input.compact ? null : (
        <p aria-hidden className="mt-2 text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
          {input.check.detail}
        </p>
      )}
      {input.check.evidenceLine ? (
        <p
          aria-hidden
          data-testid={`codevalanche-onboarding-evidence-${input.check.stepId}`}
          className="mt-2 truncate rounded-md bg-[var(--cv-surface-raised)] px-2 py-1 font-mono text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]"
          title={input.check.evidenceLine}
        >
          {input.check.evidenceLine}
        </p>
      ) : null}
    </div>
  )
}
