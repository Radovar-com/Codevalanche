"use client"

import type { ReactNode } from "react"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"

/**
 * One card, in two halves: the words, and the thing to do.
 *
 * FINAL DESIGN (owner, 14 Nov 2026). The card used to be a gradient band with
 * a miniature in it and everything else stacked underneath, which made every
 * step read as a form. Now the reading half (what this step is, in one
 * headline and one sentence) sits beside the acting half (the rows, the one
 * button), and the footer is one line across both: leave, where you are,
 * back, continue. On a narrow window the halves stack and the acting half
 * scrolls; the footer never does.
 *
 * WHY THE GRADIENT IS BUILT FROM TOKENS AND NOT A PNG. It has to invert with
 * the theme, and an asset swap is exactly the bug that produces a dark-mode
 * screen with a light-mode illustration glued to it. The acting half sits on
 * `.codevalanche-onboarding-mesh`, the same token-built wash the first design
 * used for its band.
 */
export function CodevalancheOnboardingCard(input: {
  /**
   * The picture, when the step has nothing to do but read (the welcome). It
   * fills the acting half; a step with rows passes none.
   */
  readonly figure?: ReactNode
  /** The small line above the headline: where in the guide this step is. */
  readonly eyebrow?: string
  readonly title: string
  /** The reading half, under the headline: the one sentence, and facts. */
  readonly lead?: ReactNode
  /** The acting half: rows, the one button, the live state. */
  readonly children?: ReactNode
  /** The footer row. Back lives here, beside the action it reverses. */
  readonly footer: ReactNode
  readonly testId?: string
  readonly className?: string
}) {
  return (
    <section
      data-testid={input.testId}
      /* The card takes the stage's height (`h-full`), the two halves share
         what the footer leaves, and only the acting half scrolls. The footer
         is OUTSIDE that scroll, so the primary action stays where the eye
         already is at every window height — measured before this rule: a
         card that grew with its content put "Start building" below the fold
         on a 640px window. */
      className={cn(
        "codevalanche-onboarding-card-shell flex h-full flex-col overflow-hidden rounded-[var(--ui-radius-xl)] bg-[var(--cv-surface)]",
        input.className,
      )}
    >
      {/* Side by side, the acting half scrolls on its own. Stacked (a narrow
          window), the two halves scroll together as one page: a reading half
          that kept its full height left the acting half no room at all, and
          the rows ended up painted under the footer. */}
      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_auto] content-start overflow-y-auto overscroll-contain lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:grid-rows-1 lg:overflow-hidden">
        <div className="flex min-w-0 flex-col justify-center gap-3 px-4 pb-4 pt-4 sm:px-8 lg:py-8">
          {input.eyebrow ? (
            <p data-testid="codevalanche-onboarding-eyebrow" className="text-platform-caption font-semibold uppercase tracking-[0.08em] text-[var(--codevalanche-onboarding-accent-text)]">
              {input.eyebrow}
            </p>
          ) : null}
          <h2 className="text-platform-title-xl font-semibold tracking-[var(--cv-tracking-onboarding-heading)] text-[var(--cv-fg)]">
            {input.title}
          </h2>
          {input.lead}
        </div>
        <div
          tabIndex={0}
          role="region"
          aria-label={input.title}
          className={cn(
            "codevalanche-onboarding-mesh codevalanche-onboarding-card-body flex min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain max-lg:overflow-visible lg:min-h-0 border-t border-[var(--cv-border-subtle)] px-4 py-4 sm:px-6 lg:border-s lg:border-t-0 lg:py-6",
            // Centred with auto margins, not `justify-center`: a centred flex
            // column that overflows cannot be scrolled back to its first row.
            "lg:[&>*:first-child]:mt-auto lg:[&>*:last-child]:mb-auto",
            // Stacked, a half that holds only the picture holds nothing.
            input.children ? null : "max-lg:hidden",
            PLATFORM_FOCUS_RING_INSET_CLASS,
          )}
        >
          {/* The picture is decoration: stacked, it would only push the one
              button further down, so it is drawn side by side only. */}
          {input.figure ? <div aria-hidden className="hidden w-full place-items-center lg:grid">{input.figure}</div> : null}
          {input.children}
        </div>
      </div>
      <div className="shrink-0 border-t border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-3 sm:px-6">{input.footer}</div>
    </section>
  )
}
