"use client"

import * as React from "react"
import { ErrorNotice, CircleCheck, Info, Warning, X } from "@/components/ui/icons"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"
import { formatCodevalancheVisibleFailureSentence } from "@/lib/agent/codevalancheUserFacingFailure"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

export type BannerTone = "neutral" | "info" | "success" | "warning" | "danger"

const TONE: Record<BannerTone, { box: string; icon: React.ComponentType<{ className?: string }> }> = {
  neutral: { box: "border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] [--cv-banner-ink:var(--cv-fg-muted)]", icon: Info },
  info: { box: "border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] [--cv-banner-ink:var(--cv-info)]", icon: Info },
  success: { box: "border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] [--cv-banner-ink:var(--cv-success)]", icon: CircleCheck },
  warning: { box: "border-[color-mix(in_srgb,var(--cv-warning)_34%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-warning)_6%,var(--cv-surface))] [--cv-banner-ink:var(--cv-warning)]", icon: Warning },
  danger: { box: "border-[color-mix(in_srgb,var(--cv-danger)_34%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-danger)_6%,var(--cv-surface))] [--cv-banner-ink:var(--cv-danger)]", icon: ErrorNotice },
}

/**
 * A message that belongs to a page or panel: offline, a limit reached, an
 * update ready. Rises in once. `warning` and `danger` are announced politely
 * as alerts; the rest as status. Dismiss only when the caller can bring it
 * back or the fact no longer matters; `dismissLabel` is the localized name.
 * `actionPlacement="end"` keeps one short action on the message's line (at
 * the end, wrapping under it on a narrow panel) instead of below it.
 * A support code in a text message ("[CV-RUN-001]", "(CV-PR-105)") is not
 * shown: it stays in the catalog and diagnostics (new-user audit #4).
 */
function Banner({ tone = "info", title, children, action, actionPlacement = "below", onDismiss, dismissLabel, icon, className, ...rest }: Omit<React.ComponentProps<"div">, "title" | "children"> & {
  tone?: BannerTone
  title?: React.ReactNode
  children?: React.ReactNode
  /** A Button (or two) from the library. */
  action?: React.ReactNode
  actionPlacement?: "below" | "end"
  onDismiss?: () => void
  dismissLabel?: string
  /** Replaces the tone's icon; pass null for none. */
  icon?: React.ReactNode | null
  className?: string
}) {
  const ToneIcon = TONE[tone].icon
  const message = typeof children === "string" ? formatCodevalancheVisibleFailureSentence(children, children) : children
  return (
    <div
      role={tone === "warning" || tone === "danger" ? "alert" : "status"}
      {...rest}
      data-slot="banner"
      data-tone={tone}
      className={cn(
        "cv-rise-in relative flex min-w-0 gap-3 rounded-[var(--cv-radius-panel)] border px-3 py-3",
        !title && actionPlacement === "end" ? "items-center" : "items-start",
        TONE[tone].box,
        className,
      )}
    >
      {icon === null ? null : <span aria-hidden="true" className="flex h-[1lh] shrink-0 items-center text-platform-body text-[var(--cv-banner-ink)]">{icon ?? <ToneIcon className="size-[var(--cv-icon)]" />}</span>}
      <div className={cn("min-w-0 flex-1", actionPlacement === "end" ? "flex flex-wrap items-center justify-between gap-x-3 gap-y-2" : "grid")}>
        <div className="grid min-w-0">
          {title ? <p className="text-platform-label font-semibold text-[var(--cv-fg)]">{title}</p> : null}
          {message ? <div className="text-platform-caption text-[var(--cv-fg-secondary)]">{message}</div> : null}
        </div>
        {action ? <div className={cn("flex flex-wrap gap-2", actionPlacement === "end" ? "shrink-0 -my-1" : "mt-2")}>{action}</div> : null}
      </div>
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel ?? studioT("studio.core.dismiss")}
          className={cn("cv-control cv-press ui-hover-surface -m-1 grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)]", PLATFORM_FOCUS_RING_CLASS)}
        >
          <X className="size-[var(--cv-icon)]" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}

export { Banner }
