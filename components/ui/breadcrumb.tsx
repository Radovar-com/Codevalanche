"use client"

import type { ReactNode } from "react"
import { ChevronRight } from "@/components/ui/icons"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"

export type BreadcrumbItem = {
  /** Stable key; also what `data-crumb` carries for tests. */
  id: string
  label: ReactNode
  /** Full text on hover, for a label that truncates. */
  title?: string
  /** Earlier segments go back there; the last one is where you are and has none. */
  onSelect?: () => void
}

/**
 * The separator between two segments: the side panels' "Overview › agent" and
 * "Artifacts › accounts.svg". Mirrored in right-to-left languages.
 */
function BreadcrumbSeparator({ className }: { className?: string }) {
  return <ChevronRight aria-hidden="true" data-slot="breadcrumb-separator" className={cn("size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)] rtl:rotate-180", className)} />
}

/**
 * Where a panel is, one line: earlier segments are quiet buttons that go back,
 * the last is the current place in the panel's title weight and truncates
 * first. A nav landmark with `aria-current` on the last segment.
 */
export function Breadcrumb({ items, ariaLabel, className, testId }: {
  items: readonly BreadcrumbItem[]
  ariaLabel: string
  className?: string
  testId?: string
}) {
  return (
    <nav aria-label={ariaLabel} data-slot="breadcrumb" data-testid={testId} className={cn("flex min-w-0 flex-1 items-center gap-1", className)}>
      {items.map((item, index) => {
        const last = index === items.length - 1
        return (
          <span key={item.id} className={cn("flex items-center gap-1", last ? "min-w-0" : "shrink-0")}>
            {index > 0 ? <BreadcrumbSeparator /> : null}
            {last || !item.onSelect ? (
              <span
                data-crumb={item.id}
                aria-current={last ? "page" : undefined}
                title={item.title}
                className={cn("truncate px-1 text-platform-label font-medium", last ? "text-[var(--cv-fg)]" : "text-[var(--cv-fg-secondary)]")}
              >
                {item.label}
              </span>
            ) : (
              <button
                type="button"
                data-crumb={item.id}
                title={item.title}
                onClick={item.onSelect}
                className={cn(
                  "cv-control cv-text-target ui-hover-surface max-w-[calc(var(--cv-u)*192)] overflow-x-clip text-ellipsis whitespace-nowrap rounded-[var(--cv-radius-control)] px-1 text-platform-label font-medium text-[var(--cv-fg-secondary)]",
                  PLATFORM_FOCUS_RING_CLASS,
                )}
              >
                {item.label}
              </button>
            )}
          </span>
        )
      })}
    </nav>
  )
}
