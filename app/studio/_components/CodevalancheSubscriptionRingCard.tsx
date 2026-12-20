"use client"

import { ChevronRight } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { ProgressBar } from "@/components/ui/progress"
import { StatusPill } from "@/components/ui/status"
import { ProviderIcon } from "./ProviderIcon"
import { resolveCodevalancheSubscriptionFill } from "./codevalancheSubscriptionRingFill"
import type {
  CodevalancheSubscriptionRingView,
  CodevalancheSubscriptionWindowView,
} from "./codevalancheSubscriptionRingsModel"

/**
 * The card beside a subscription ring: who it is, then one block per window the
 * provider reported. Every figure is already worded by the model; this only
 * lays it out.
 *
 * The bar shows the share REMAINING, in the same severity colour as its ring. The
 * thin tick on it is where the share left SHOULD be by now if usage were even
 * across the window: a fill that reaches past the tick is in reserve, one that
 * stops short of it is in deficit, and the line under the bar says by how much.
 */
export function CodevalancheSubscriptionRingCard(input: {
  readonly ring: CodevalancheSubscriptionRingView
  readonly detailsLabel: string
  readonly noReadingLabel: string
  readonly shownInRingLabel?: string
  readonly onDetails?: () => void
}) {
  const { ring } = input
  return (
    <div className="min-w-0 text-platform-caption" data-testid="codevalanche-subscription-card" data-account={ring.key}>
      <div className="flex min-w-0 items-center gap-2">
        <ProviderIcon provider={ring.driverId} agentId={ring.agentId} className="size-[var(--cv-icon)] shrink-0" />
        <span className="min-w-0 truncate font-semibold text-[var(--cv-fg)]" data-testid="codevalanche-subscription-card-provider">
          {ring.providerLabel}
        </span>
        {ring.planLabel ? (
          <span className="min-w-0 truncate text-[var(--cv-fg-muted)]" data-testid="codevalanche-subscription-card-plan">
            {ring.planLabel}
          </span>
        ) : null}
      </div>
      {ring.accountLabel ? (
        <p className="mt-1 truncate text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-subscription-card-account">
          {ring.accountLabel}
        </p>
      ) : null}
      {ring.rows.length > 0 ? (
        <div className="mt-2 space-y-3">
          {ring.rows.map((row) => <WindowBlock key={row.id} row={row} showResetBelow={ring.provider === "antigravity"}
            ringLabel={row.id === ring.outerWindowId ? input.shownInRingLabel : undefined} />)}
        </div>
      ) : !ring.details?.length ? (
        <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-subscription-card-empty">
          {input.noReadingLabel}
        </p>
      ) : null}
      {ring.details?.length ? (
        <dl className={ring.rows.length ? "mt-3 space-y-2 border-t border-[var(--cv-border-subtle)] pt-2" : "mt-2 space-y-2"}>
          {ring.details.map((detail) => (
            <div key={detail.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3"
              data-testid="codevalanche-subscription-card-detail" data-detail={detail.id}>
              <dt className="font-medium text-[var(--cv-fg)]">{detail.label}</dt>
              {detail.value !== null ? <dd className="text-end tabular-nums text-[var(--cv-fg-muted)]">{detail.value}</dd> : null}
              {detail.notes?.map((note) => (
                <dd key={note} className="col-span-2 mt-1 tabular-nums text-[var(--cv-fg-muted)]">{note}</dd>
              ))}
            </div>
          ))}
        </dl>
      ) : null}
      {/* No place to go, no Details row: a control that does nothing is not shown. */}
      {input.onDetails ? <Button
        variant="native"
        size="unstyled"
        type="button"
        onClick={input.onDetails}
        data-testid="codevalanche-subscription-details"
        className="mt-3 flex w-full items-center justify-between rounded-sm border-t border-[var(--cv-border-subtle)] pt-2 text-start text-[var(--cv-fg-muted)] hover:text-[var(--cv-fg)]"
      >
        <span>{input.detailsLabel}</span>
        <ChevronRight className="size-[var(--cv-icon)] shrink-0 rtl:rotate-180" aria-hidden />
      </Button> : null}
    </div>
  )
}

function WindowBlock(input: { readonly row: CodevalancheSubscriptionWindowView; readonly showResetBelow: boolean; readonly ringLabel?: string }) {
  const { row, showResetBelow, ringLabel } = input
  const fill = resolveCodevalancheSubscriptionFill({ severity: row.severity, stale: row.stale })
  const reset = row.resetText ? <span className="shrink-0 tabular-nums text-[var(--cv-fg-muted)]" data-testid="codevalanche-subscription-window-reset">{row.resetText}</span> : null
  return (
    <div
      data-testid="codevalanche-subscription-window"
      data-window={row.id}
      data-stale={row.stale ? "true" : undefined}
      data-severity={row.severity ?? undefined}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className={showResetBelow ? "min-w-0 font-medium text-[var(--cv-fg)]" : "min-w-0 truncate font-medium text-[var(--cv-fg)]"} data-testid="codevalanche-subscription-window-title">{row.title}</span>
          {row.leftText ? (
            <span className="shrink-0 tabular-nums text-[var(--cv-fg-muted)]" data-testid="codevalanche-subscription-window-left">{row.leftText}</span>
          ) : null}
        </div>
        {!showResetBelow ? reset : null}
      </div>
      {showResetBelow ? (
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          {reset}
          {ringLabel ? <StatusPill tone="neutral">{ringLabel}</StatusPill> : null}
        </div>
      ) : null}
      {row.leftPercent !== null ? (
        <div
          className="relative mt-2 w-full"
          data-testid="codevalanche-subscription-window-bar"
        >
          <ProgressBar value={row.leftPercent / 100} label={[row.title,row.leftText].filter(Boolean).join(" · ")} size="sm"
            indicatorProps={{"data-testid":"codevalanche-subscription-window-bar-fill",style:{background:fill,opacity:row.stale ? 0.7 : 1}}} />
          {row.pace ? (
            <div
              className="absolute -inset-y-0.5 w-0.5 rounded-full bg-[var(--cv-fg)]"
              data-testid="codevalanche-subscription-pace-mark"
              style={{ left: `calc(${row.pace.markPercent}% - 1px)` }}
            />
          ) : null}
        </div>
      ) : null}
      {row.stale && row.staleText ? (
        <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-subscription-window-updated">{row.staleText}</p>
      ) : row.pace ? (
        <div className="mt-1 flex min-w-0 items-baseline justify-between gap-3 text-platform-caption text-[var(--cv-fg-muted)]">
          <span className="min-w-0 truncate" data-testid="codevalanche-subscription-pace-standing" data-standing={row.pace.standing}>{row.pace.standingText}</span>
          {row.pace.projectionText ? (
            <span className="shrink-0 text-end" data-testid="codevalanche-subscription-pace-projection" data-projection={row.pace.projection}>{row.pace.projectionText}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
