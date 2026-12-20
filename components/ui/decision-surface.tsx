"use client"

import { createContext, useContext, type ComponentProps, type ReactNode } from "react"
import { Button } from "./button"
import { Card } from "./card"
import { cn } from "@/lib/utils"

/** The text block of a decision row. It asks for 320 units of the text size and takes the free space of its line. */
export const DECISION_SURFACE_BODY_CLASS = "min-w-0 flex-[999_1_calc(var(--cv-u)*320)]"
/** The actions block of a decision row: its own width beside the text, the full line once it has wrapped under it. */
export const DECISION_SURFACE_ACTIONS_CLASS = "flex-[1_1_auto]"

const CompactDecisionContext = createContext(false)

export function CompactDecisionCards({ children }: { children: ReactNode }) {
  return <CompactDecisionContext.Provider value={true}>{children}</CompactDecisionContext.Provider>
}

export function useCompactDecisionCards() {
  return useContext(CompactDecisionContext)
}

export function DecisionButton({ variant = "default", className, ...props }: Omit<ComponentProps<typeof Button>, "size">) {
  return <Button type="button" variant={variant} size="xs"
    data-emphasis={variant === "default" ? "primary" : "secondary"}
    className={cn("cv-decision-button", className)} {...props} />
}

export type DecisionSurfaceTone = "neutral" | "running" | "waiting" | "success" | "warning" | "danger"

const DECISION_SURFACE_TONE_CLASS: Record<DecisionSurfaceTone, string> = {
  neutral: "",
  running: "",
  success: "border-[color-mix(in_srgb,var(--cv-success)_32%,var(--cv-border-subtle))]",
  waiting: "border-[color-mix(in_srgb,var(--cv-warning)_36%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-warning)_6%,var(--cv-surface))]",
  warning: "border-[color-mix(in_srgb,var(--cv-warning)_36%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-warning)_6%,var(--cv-surface))]",
  danger: "border-[color-mix(in_srgb,var(--cv-danger)_34%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-danger)_6%,var(--cv-surface))]",
}

/** A quiet decision/recovery card. The caller owns every action and its state. */
export function DecisionSurface({ children, tone = "neutral", stacked, align = "start" }: {
  children: ReactNode
  tone?: DecisionSurfaceTone
  stacked?: boolean
  align?: "start" | "center"
}) {
  const compact = useCompactDecisionCards()
  // An enclosing decision card provides the frame and heading.
  if (compact) return <div className="cv-decision-surface" data-tone={tone}>{children}</div>
  // Side by side only when the place it sits in is wide enough for the text AND the actions: in a narrow column, the
  // left bar's DECISIONS for one (SPEC-DECISIONS, 14 Nov 2026), the actions go under the text. The measure is the
  // content, not a fixed breakpoint, so it also holds at a large text size (owner, 16 Nov 2026: nothing is cut at 24):
  // the row wraps when DECISION_SURFACE_BODY_CLASS and the actions do not fit on one line.
  return <div className="min-w-0"><Card variant="inset" padding="none" data-tone={tone} className={cn(
    "flex gap-2 border px-3 py-2 shadow-none",
    stacked ? "flex-col" : `flex-row flex-wrap ${align === "center" ? "items-center" : "items-start"}`,
    "codevalanche-composer-edge",
    DECISION_SURFACE_TONE_CLASS[tone],
  )}>{children}</Card></div>
}
