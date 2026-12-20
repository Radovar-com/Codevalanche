"use client"

import * as React from "react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

type StepProgressState = "done" | "current" | "upcoming"
export type StepProgressStep = {
  id: string
  /** The localized name read for this step ("Step 2 of 4: Project — current step"). */
  label: string
  state: StepProgressState
  testId?: string
}

/**
 * How far along a short, fixed sequence you are: one dash per step, the one in
 * hand longer and in the accent, the ones behind it tinted, the rest quiet.
 *
 * With `onSelect` each dash is a button that goes to its step; without it the
 * row is one image named by `ariaLabel`. A dash is 4px tall but its button is
 * 24px, so the target is reachable by pointer and by touch. Colour is not the
 * only signal: the current dash is also the wide one, and every step has its
 * own name for screen readers.
 */
function StepProgress({ steps, onSelect, ariaLabel, disabled = false, className, ...props }: Omit<React.ComponentProps<"ol">, "onSelect"> & {
  steps: readonly StepProgressStep[]
  onSelect?: (id: string) => void
  ariaLabel: string
  disabled?: boolean
}) {
  const dash = (state: StepProgressState) => (
    <span
      aria-hidden="true"
      data-slot="step-progress-dash"
      className={cn(
        "block h-1 rounded-[var(--cv-radius-pill)] transition-[width,background-color] duration-[var(--cv-dur-state)] ease-[var(--cv-ease-enter)] motion-reduce:transition-none",
        state === "current" ? "w-7 bg-[var(--cv-accent)]"
          : state === "done" ? "w-5 bg-[color-mix(in_srgb,var(--cv-accent)_55%,transparent)]"
            : "w-5 bg-[var(--cv-border)]",
      )}
    />
  )
  if (!onSelect) {
    return (
      <ol data-slot="step-progress" role="img" aria-label={ariaLabel} className={cn("inline-flex items-center gap-1", className)} {...props}>
        {steps.map((step) => <li key={step.id} data-state={step.state} className="flex">{dash(step.state)}</li>)}
      </ol>
    )
  }
  return (
    <ol data-slot="step-progress" aria-label={ariaLabel} className={cn("inline-flex items-center", className)} {...props}>
      {steps.map((step) => (
        <li key={step.id} data-state={step.state} className="flex">
          <Button
            variant="native"
            size="unstyled"
            type="button"
            data-testid={step.testId}
            aria-label={step.label}
            aria-current={step.state === "current" ? "step" : undefined}
            aria-disabled={disabled || undefined}
            onClick={() => { if (!disabled) onSelect(step.id) }}
            className={cn(
              "grid h-[var(--cv-control-sm)] place-items-center rounded-[var(--cv-radius-control)] px-1 outline-none",
              "hover:[&>span]:bg-[var(--cv-accent)] focus-visible:ring-2 focus-visible:ring-[var(--cv-accent)]",
              disabled && "cursor-default opacity-60",
            )}
          >
            {dash(step.state)}
          </Button>
        </li>
      ))}
    </ol>
  )
}

export { StepProgress }
