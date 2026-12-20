/**
 * Canonical status-tone class strings for inline status pills, badges,
 * and ring-bordered chips inside workspace and studio panels.
 *
 * Codevalanche V2 surfaces previously used ad-hoc emerald/amber/rose
 * tailwind tuples replicated across more than a dozen panel files. This
 * module centralizes the tone vocabulary so visual feedback stays consistent
 * and is easy to retheme later.
 *
 * Tone vocabulary
 * - `success` — completed / passed / OK
 * - `warning` — degraded / partial / warn
 * - `danger`  — failed / blocked
 * - `info`    — informational / pending / system / user voice
 * - `neutral` — default / muted / system role
 *
 * Surface variants
 * - `STATUS_TONE_BG_TEXT`         — flat pill, light text shade
 *   (`bg-{c}-50 text-{c}-700`)
 * - `STATUS_TONE_BG_TEXT_STRONG`  — flat pill, strong text shade
 *   (`bg-{c}-50 text-{c}-800`) — preferred for badges next to body copy
 * - `STATUS_TONE_BORDER_BG_TEXT`  — bordered pill / surface tile
 *   (`border-{c}-200 bg-{c}-50 text-{c}-900`)
 * - `STATUS_TONE_BG_TEXT_RING`    — ringed pill (no left/right border collapse)
 *   (`bg-{c}-50 text-{c}-800 ring-1 ring-{c}-200`)
 *
 * This module intentionally stays component-free and outside `app/` so
 * server components can call it.
 */

export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral"

export const STATUS_TONE_BG_TEXT: Record<StatusTone, string> = {
  success:
    "bg-[color-mix(in_srgb,var(--ui-success)_14%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-success)_65%,var(--codevalanche-neutral-900))]",
  warning:
    "bg-[color-mix(in_srgb,var(--ui-warning)_16%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-warning)_65%,var(--codevalanche-neutral-900))]",
  danger:
    "bg-[color-mix(in_srgb,var(--ui-danger)_14%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-danger)_65%,var(--codevalanche-neutral-900))]",
  info:
    "bg-[color-mix(in_srgb,var(--ui-info)_14%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-info)_65%,var(--codevalanche-neutral-900))]",
  neutral: "bg-[var(--codevalanche-neutral-100)] text-[var(--codevalanche-neutral-700)]",
}

export const STATUS_TONE_BG_TEXT_STRONG: Record<StatusTone, string> = {
  success:
    "bg-[color-mix(in_srgb,var(--ui-success)_18%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-success)_65%,var(--codevalanche-neutral-900))]",
  warning:
    "bg-[color-mix(in_srgb,var(--ui-warning)_20%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-warning)_65%,var(--codevalanche-neutral-900))]",
  danger:
    "bg-[color-mix(in_srgb,var(--ui-danger)_18%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-danger)_65%,var(--codevalanche-neutral-900))]",
  info:
    "bg-[color-mix(in_srgb,var(--ui-info)_18%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-info)_65%,var(--codevalanche-neutral-900))]",
  neutral: "bg-[var(--codevalanche-neutral-100)] text-[var(--codevalanche-neutral-800)]",
}

export const STATUS_TONE_BORDER_BG_TEXT: Record<StatusTone, string> = {
  success:
    "border-[color-mix(in_srgb,var(--ui-success)_34%,var(--ui-border-subtle))] bg-[color-mix(in_srgb,var(--ui-success)_14%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-success)_65%,var(--codevalanche-neutral-900))]",
  warning:
    "border-[color-mix(in_srgb,var(--ui-warning)_36%,var(--ui-border-subtle))] bg-[color-mix(in_srgb,var(--ui-warning)_16%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-warning)_65%,var(--codevalanche-neutral-900))]",
  danger:
    "border-[color-mix(in_srgb,var(--ui-danger)_34%,var(--ui-border-subtle))] bg-[color-mix(in_srgb,var(--ui-danger)_14%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-danger)_65%,var(--codevalanche-neutral-900))]",
  info:
    "border-[color-mix(in_srgb,var(--ui-info)_34%,var(--ui-border-subtle))] bg-[color-mix(in_srgb,var(--ui-info)_14%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-info)_65%,var(--codevalanche-neutral-900))]",
  neutral:
    "border-[var(--codevalanche-neutral-200)] bg-[var(--codevalanche-neutral-50)] text-[var(--codevalanche-neutral-900)]",
}

export const STATUS_TONE_BG_TEXT_RING: Record<StatusTone, string> = {
  success:
    "bg-[color-mix(in_srgb,var(--ui-success)_18%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-success)_65%,var(--codevalanche-neutral-900))] ring-1 ring-[color-mix(in_srgb,var(--ui-success)_34%,transparent)]",
  warning:
    "bg-[color-mix(in_srgb,var(--ui-warning)_20%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-warning)_65%,var(--codevalanche-neutral-900))] ring-1 ring-[color-mix(in_srgb,var(--ui-warning)_36%,transparent)]",
  danger:
    "bg-[color-mix(in_srgb,var(--ui-danger)_18%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-danger)_65%,var(--codevalanche-neutral-900))] ring-1 ring-[color-mix(in_srgb,var(--ui-danger)_34%,transparent)]",
  info:
    "bg-[color-mix(in_srgb,var(--ui-info)_18%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-info)_65%,var(--codevalanche-neutral-900))] ring-1 ring-[color-mix(in_srgb,var(--ui-info)_34%,transparent)]",
  neutral:
    "bg-[var(--codevalanche-neutral-50)] text-[var(--codevalanche-neutral-800)] ring-1 ring-[var(--codevalanche-neutral-200)]",
}
