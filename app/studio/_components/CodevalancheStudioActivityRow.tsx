"use client"

import type { ComponentProps, ReactNode } from "react"
import { ChevronDown, ExternalLink } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

type ActivityRowProps = Omit<ComponentProps<"button">, "disabled" | "children" | "value"> & {
  icon?: ReactNode
  /** A separate leading control for an editable or checkable row. */
  leadingAction?: ReactNode
  label: ReactNode
  trailing?: ReactNode
  value?: ReactNode
  /** A separate trailing control, never nested inside the main row button. */
  action?: ReactNode
  /** Only secondary folder reveal controls wait for pointer/focus entry. */
  actionOnHover?: boolean
  /** Shared overlay triggers supply their own pointer and keyboard handlers. */
  interactive?: boolean
  chevron?: boolean
  external?: boolean
  /** Keep short key labels (e.g. Branch, Environment) intact instead of truncating them. */
  protectLabel?: boolean
  /** Allow long status/error/comment messages to wrap calmly up to 2 lines. */
  wrapLabel?: boolean
  /** Subtle semantic surface treatment for warning callouts, accent actions, or destructive rows. */
  tone?: "default" | "warning" | "accent" | "destructive"
}

/** The common Activity row: static values stay readable when no action can run. */
export function CodevalancheStudioActivityRow({
  icon, leadingAction, label, trailing, value, action, actionOnHover, interactive, chevron, external,
  protectLabel, wrapLabel, tone = "default", className, onClick, title, ...buttonProps
}: ActivityRowProps) {
  const isButton = interactive || Boolean(onClick)
  const iconSlot = cn(
    "flex size-6 shrink-0 items-center justify-center text-[var(--cv-fg-muted)] transition-colors duration-150",
    tone === "destructive"
      ? "group-hover/activity:text-[var(--cv-danger)]"
      : isButton || action || leadingAction ? "group-hover/activity:text-[var(--cv-fg)]" : null,
  )
  const contentClass = cn("flex min-w-0 flex-1 gap-1.5", wrapLabel ? "h-auto items-start" : "h-full items-center")
  const labelClass = cn(
    "min-w-0",
    protectLabel ? "shrink-0" : "flex-1",
    wrapLabel ? "line-clamp-2 whitespace-normal pt-0.5 leading-[1.38]" : "truncate",
    isButton && tone === "default" ? "text-[var(--cv-fg)]" : null,
    tone === "destructive" ? "group-hover/activity:text-[var(--cv-danger)]" : null,
  )
  const content = <>
    {leadingAction == null ? <span aria-hidden className={iconSlot}>{icon}</span> : null}
    <span data-slot="activity-label" className={labelClass}>{label}</span>
    {trailing != null ? <span className={cn("min-w-0 truncate text-end text-[var(--cv-fg-muted)] tabular-nums", protectLabel ? "flex-1" : "max-w-[55%]", wrapLabel ? "pt-0.5" : null)}>{trailing}</span> : null}
    {chevron ? <ChevronDown aria-hidden className="size-3.5 shrink-0 text-[var(--cv-fg-muted)]" /> : null}
    {external ? <ExternalLink aria-hidden className="size-3.5 shrink-0 text-[var(--cv-fg-muted)]" /> : null}
  </>
  const toneClass = tone === "warning"
    ? "mx-1 my-0.5 rounded-[var(--cv-radius-control)] border border-[color-mix(in_srgb,var(--cv-warning)_24%,transparent)] bg-[color-mix(in_srgb,var(--cv-warning)_10%,transparent)] px-2 text-[var(--cv-warning)]"
    : tone === "accent"
      ? "mt-0.5 border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-fg)_5%,transparent)] hover:bg-[color-mix(in_srgb,var(--cv-fg)_10%,transparent)]"
      : tone === "destructive"
        ? "ui-hover-destructive hover:text-[var(--cv-danger)]"
        : isButton || action || leadingAction ? "ui-hover-surface focus-within:bg-[var(--cv-surface-hover)]" : null
  return <div data-slot="activity-row" className={cn(
    "group/activity flex min-w-0 gap-1.5 rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-normal text-[var(--cv-fg-secondary)] transition-colors duration-150",
    wrapLabel ? "min-h-[30px] items-start py-1" : "h-7 items-center",
    toneClass,
    className,
  )} title={!isButton ? title : undefined}>
    {leadingAction != null ? <span className={iconSlot}>{leadingAction}</span> : null}
    {isButton ? <Button variant="native" size="unstyled" type="button" className={cn(contentClass, "rounded-[var(--cv-radius-control)] text-start outline-none focus-visible:bg-[var(--cv-surface-hover)]")} title={title} onClick={onClick} {...buttonProps}>{content}</Button>
      : <div className={contentClass} data-testid={buttonProps["data-testid" as keyof typeof buttonProps] as string | undefined}>{content}</div>}
    {value != null ? <span className={cn("flex min-w-0 max-w-[55%] shrink items-center justify-end gap-1 text-end text-[var(--cv-fg-muted)] tabular-nums", wrapLabel ? "pt-0.5" : null)}>{typeof value === "string" ? <span className="min-w-0 truncate">{value}</span> : value}</span> : null}
    {action ? <span className={cn("flex shrink-0 items-center", wrapLabel ? "pt-0.5" : null, actionOnHover && "opacity-0 transition-opacity duration-150 group-hover/activity:opacity-100 group-focus-within/activity:opacity-100")}>{action}</span> : null}
  </div>
}
