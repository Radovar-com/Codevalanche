import type { CodevalancheSubscriptionSeverity } from "./codevalancheSubscriptionRingsModel.ts"

/**
 * The colour of a ring or a bar: the SEVERITY of the share left, never the
 * identity of the window (owner, 14 Oct 2026). Read like a traffic light: calm,
 * slightly muted green while at least half is left; amber under half; red under
 * 20% left.
 *
 * A reading that is too old, or has no grade, is drawn in the neutral ink: green
 * says "there is room, now", and a past reading has no evidence for that.
 */
const CODEVALANCHE_SUBSCRIPTION_FILL: Readonly<Record<CodevalancheSubscriptionSeverity | "neutral", string>> = {
  ok: "color-mix(in srgb, var(--cv-success) 78%, var(--cv-fg-muted))",
  warning: "var(--cv-warning)",
  danger: "var(--cv-danger)",
  neutral: "color-mix(in srgb, var(--cv-fg-muted) 55%, transparent)",
}

export function resolveCodevalancheSubscriptionFill(input: {
  readonly severity: CodevalancheSubscriptionSeverity | null
  readonly stale: boolean
}): string {
  if (input.stale || input.severity === null) return CODEVALANCHE_SUBSCRIPTION_FILL.neutral
  return CODEVALANCHE_SUBSCRIPTION_FILL[input.severity]
}
