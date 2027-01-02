"use client"
import { LoadingState, EmptyState } from "@/components/ui/screen-states"

/**
 * CodevalancheProfileActivityHeatmap — the tokens-per-day grid on Settings -> Profile.
 *
 * This file contains NO date arithmetic and NO bucketing, on purpose.
 *
 * The usage ledger already produces one zero-filled cell per day, and
 * `codevalancheProfileSettingsModel.ts` already turns that list into seven-slot week
 * columns, month labels, intensity levels and hover text. A heatmap that
 * re-derived any of that would be a second calendar implementation living in
 * JSX where `node --test` cannot reach it — and the two calendars would
 * disagree the first time a window started mid-week or crossed a DST boundary.
 * Everything here is a pure function of `model`.
 *
 * The other defect this shape prevents: an EMPTY window and an UNREAD window
 * rendering identically. Both would otherwise be a field of grey squares, which
 * claims "you did nothing" when the truth may be "the second pass has not run".
 * They are separate states with separate copy.
 */

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type {
  CodevalancheProfileHeatmapColumn,
  CodevalancheProfileHeatmapLegendBucket,
  CodevalancheProfileHeatmapLevel,
  CodevalancheProfileHeatmapModel,
} from "./codevalancheProfileSettingsModel.ts"

function joinClassNames(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((value): value is string => Boolean(value) && value !== "").join(" ")
}

/**
 * Intensity ramp, keyed exhaustively by the level union.
 *
 * `Record<CodevalancheProfileHeatmapLevel, string>` rather than an array: widening
 * the level union without adding a shade becomes a type error here instead of a
 * row of transparent cells at runtime. Level 0 is a surface tone rather than a
 * faint tint of the accent, so "no tokens" never reads as "a few tokens".
 */
const CODEVALANCHE_PROFILE_HEATMAP_LEVEL_CLASS: Record<CodevalancheProfileHeatmapLevel, string> = {
  0: "bg-[color-mix(in_srgb,var(--cv-fg)_9%,transparent)]",
  1: "bg-[color-mix(in_srgb,var(--codevalanche-primary)_24%,transparent)]",
  2: "bg-[color-mix(in_srgb,var(--codevalanche-primary)_46%,transparent)]",
  3: "bg-[color-mix(in_srgb,var(--codevalanche-primary)_72%,transparent)]",
  4: "bg-[var(--codevalanche-primary)]",
}

const CELL_CLASS = "aspect-square w-full min-w-0 rounded-[var(--ui-radius-xs)]"

export function CodevalancheProfileActivityHeatmapLegend(input: {
  buckets: readonly CodevalancheProfileHeatmapLegendBucket[]
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
      <span>{studioT("studio.profile.heatmap.less")}</span>
      <span className="flex items-center gap-1">
        {input.buckets.map((bucket) => (
          <span
            key={bucket.level}
            className={joinClassNames(
              "h-2.5 w-2.5 shrink-0 rounded-[var(--ui-radius-xs)]",
              CODEVALANCHE_PROFILE_HEATMAP_LEVEL_CLASS[bucket.level],
            )}
            title={studioT("studio.profile.heatmap.bucketTokens", { range: bucket.label })}
            data-heatmap-legend-level={bucket.level}
          />
        ))}
      </span>
      <span>{studioT("studio.core.moreTitlecase")}</span>
    </div>
  )
}

function CodevalancheProfileHeatmapColumnCells(input: { column: CodevalancheProfileHeatmapColumn }) {
  return (
    <div className="cv-heatmap-column flex min-w-0 flex-1 flex-col gap-1">
      {input.column.slots.map((slot) =>
        slot.kind === "pad" ? (
          // A pad is calendar padding before the first recorded day, not an idle
          // day. Drawing it as a level-0 cell would invent a day that the window
          // does not contain.
          <span key={slot.key} className={joinClassNames(CELL_CLASS, "bg-transparent")} />
        ) : (
          <span
            key={slot.key}
            className={joinClassNames(
              CELL_CLASS,
              CODEVALANCHE_PROFILE_HEATMAP_LEVEL_CLASS[slot.cell.level],
            )}
            title={slot.cell.title}
            data-heatmap-date={slot.cell.date}
            data-heatmap-level={slot.cell.level}
          />
        ),
      )}
    </div>
  )
}

export function CodevalancheProfileActivityHeatmap(input: {
  onRetry: () => void
  model: CodevalancheProfileHeatmapModel
  className?: string
}) {
  const { model } = input

  if (model.state === "pending") {
    return (
      <div
        className={joinClassNames(
          "flex h-24 w-full items-center justify-center rounded-xl border border-dashed border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 text-platform-caption text-[var(--cv-fg-muted)]",
          input.className,
        )}
        data-heatmap-state="pending"
        aria-busy="true"
      >
        <LoadingState label={model.message} />
      </div>
    )
  }

  if (model.state === "empty") {
    return (
      <div
        className={joinClassNames(
          "flex h-24 w-full items-center justify-center rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 text-platform-caption text-[var(--cv-fg-muted)]",
          input.className,
        )}
        data-heatmap-state="empty"
      >
        <EmptyState message={model.message} actionLabel={studioT("studio.core.refresh")} onAction={input.onRetry} className="justify-items-center text-center" />
      </div>
    )
  }

  return (
    <div
      className={joinClassNames("flex w-full min-w-0 flex-col gap-2", input.className)}
      data-heatmap-state="ready"
    >
      <div
        className="flex w-full min-w-0 gap-1"
        role="img"
        aria-label={studioT("studio.profile.heatmap.tokensPerDay", { window: model.windowLabel })}
      >
        {model.columns.map((column) => (
          <CodevalancheProfileHeatmapColumnCells key={column.key} column={column} />
        ))}
      </div>

      {/* Month labels come from the model, one per column, already deduplicated. */}
      <div className="flex w-full min-w-0 gap-1" aria-hidden="true">
        {model.columns.map((column) => (
          <span
            key={column.key}
            className="cv-heatmap-column min-w-0 flex-1 overflow-visible text-platform-caption leading-none whitespace-nowrap text-[var(--ui-text-placeholder)]"
          >
            {column.monthLabel ?? ""}
          </span>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-platform-caption text-[var(--cv-fg-muted)]">
          {model.windowLabel}
        </span>
        <CodevalancheProfileActivityHeatmapLegend buckets={model.legend} />
      </div>
    </div>
  )
}
