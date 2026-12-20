"use client"

import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * Ghost (skeleton) loading primitives for the Codevalanche platform shell.
 *
 * WHY THIS EXISTS
 * ---------------
 * Before this file the platform had two loading vocabularies and no rule for
 * choosing between them: 110 spinner occurrences across `app/` and
 * `components/`, and a handful of hand-rolled `animate-pulse` rectangles copied
 * from surface to surface (settings API keys, the import section, the profile
 * panel, the deferred transcript mount) — each with its own radius, its own
 * background token, and its own idea of what a screen reader should hear.
 *
 * A spinner is an honest answer to "something is happening and I cannot tell
 * you what shape it will be". It is the WRONG answer for a content area whose
 * shape is already known: the settings form, the conversation list, the model
 * library, the provider rows. There the spinner throws away information the app
 * already has, and it replaces a stable layout with a centred dot that then
 * jumps into a completely different layout when the data lands.
 *
 * THE POLICY
 * ----------
 *   1. Content area whose shape is known  -> a skeleton that MATCHES the shape.
 *   2. An action (a button, a row control) -> an inline spinner inside the
 *      control, because the shape is a control that is already on screen.
 *
 * ARIA
 * ----
 * Bones are decoration. Every bone carries `aria-hidden`, so a screen reader
 * never walks a list of empty boxes. The ONE element that talks is
 * `SkeletonRegion`: it carries `aria-busy`, `role="status"`, `aria-live="polite"`
 * and a single visually-hidden label. That is one announcement per loading
 * region, not one per bone — which is exactly the defect a naive skeleton
 * conversion introduces.
 *
 * MOTION
 * ------
 * The shimmer is a moving background GRADIENT over a solid base colour
 * (`.cv-skeleton` in `app/globals.css`). Under `prefers-reduced-motion: reduce`
 * the gradient is removed entirely and the base colour remains, so the bone is
 * still visible and still reads as "not content" — it just stops moving. This
 * is deliberate: an opacity pulse would leave the reduced-motion user with a
 * bone frozen at whatever opacity the guard happened to stop it on.
 */

/* ────────────────────────────────────────────────────────── counting bones */

/**
 * Clamp a caller-supplied bone/row/line count to at least one whole bone.
 *
 * `Math.max(1, Math.floor(n))` looks like it does this and does not:
 * `Math.floor(NaN)` is `NaN`, `Math.max(1, NaN)` is `NaN`, and
 * `Array.from({ length: NaN })` is EMPTY. A count derived from data — "one bone
 * per provider we expect", "one per cached row" — reaches NaN the moment the
 * data is still loading, which is precisely when the skeleton is on screen. The
 * failure mode is a loading region that renders its live-region label and no
 * bones at all: an invisible wait.
 */
export function boneCount(value: number): number {
  if (!Number.isFinite(value)) return 1
  const floored = Math.floor(value)
  return floored < 1 ? 1 : floored
}

/* ─────────────────────────────────────────────────────────────── the bone */

export interface SkeletonProps {
  /** Tailwind sizing/rounding for this bone. */
  readonly className?: string
  /**
   * Inline width, for bones whose width is data-derived (a text line that
   * should not always be the same length). Prefer `className` where the width
   * is a fixed part of the design.
   */
  readonly width?: string
}

/**
 * A single bone. Always `aria-hidden` — see the ARIA note above.
 *
 * `.cv-skeleton` supplies the base colour, the radius floor and the shimmer;
 * `className` supplies the geometry.
 */
export function Skeleton({ className, width }: SkeletonProps) {
  return (
    <span
      aria-hidden="true"
      data-skeleton-bone=""
      className={cn("cv-skeleton block h-4 w-full", className)}
      style={width ? { width } : undefined}
    />
  )
}

/* ────────────────────────────────────────────────────────────── the region */

export interface SkeletonRegionProps {
  /**
   * What is loading, in the user's language. Comes from a localization bundle
   * at the call site — this primitive never invents copy.
   */
  readonly label: string
  readonly className?: string
  readonly children: ReactNode
  readonly "data-testid"?: string
}

/**
 * The only element in a skeleton tree that a screen reader hears.
 *
 * `aria-busy` marks the region as not-yet-settled for assistive tech that
 * understands it; `role="status"` + `aria-live="polite"` deliver ONE polite
 * announcement of `label` when the region appears. Consumers must not add
 * `role="status"` to anything inside.
 */
export function SkeletonRegion({
  label,
  className,
  children,
  "data-testid": testId,
}: SkeletonRegionProps) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      data-skeleton-region=""
      data-testid={testId}
      className={cn("min-w-0", className)}
    >
      <span className="sr-only">{label}</span>
      {children}
    </div>
  )
}

/* ───────────────────────────────────────────────────────────── text shapes */

const TEXT_LINE_HEIGHT = "h-3"

export interface SkeletonTextProps {
  readonly lines?: number
  readonly className?: string
  readonly lineClassName?: string
  /**
   * The last line is short, because real paragraphs end mid-line. A block of
   * equal-length bars reads as a table, not as prose.
   */
  readonly lastLineWidth?: string
}

export function SkeletonText({
  lines = 3,
  className,
  lineClassName,
  lastLineWidth = "62%",
}: SkeletonTextProps) {
  const total = boneCount(lines)
  return (
    <span className={cn("flex flex-col gap-2", className)}>
      {Array.from({ length: total }, (_, index) => (
        <Skeleton
          key={index}
          className={cn(TEXT_LINE_HEIGHT, "rounded-[var(--cv-radius-control)]", lineClassName)}
          width={index === total - 1 && total > 1 ? lastLineWidth : undefined}
        />
      ))}
    </span>
  )
}

/* ──────────────────────────────────────────────────────── avatars and tiles */

const AVATAR_SIZE_CLASS = {
  sm: "h-6 w-6",
  md: "h-8 w-8",
  lg: "h-10 w-10",
} as const

type SkeletonAvatarSize = keyof typeof AVATAR_SIZE_CLASS

function SkeletonAvatar({
  size = "md",
  className,
}: {
  readonly size?: SkeletonAvatarSize
  readonly className?: string
}) {
  return <Skeleton className={cn(AVATAR_SIZE_CLASS[size], "shrink-0 rounded-full", className)} />
}

/** A square thumbnail/icon placeholder — the non-human counterpart of an avatar. */
function SkeletonTile({
  size = "md",
  className,
}: {
  readonly size?: SkeletonAvatarSize
  readonly className?: string
}) {
  return <Skeleton className={cn(AVATAR_SIZE_CLASS[size], "shrink-0 rounded-[var(--cv-radius-control)]", className)} />
}

/* ───────────────────────────────────────────────────────────────── the row */

export interface SkeletonRowProps {
  readonly leading?: "avatar" | "tile" | "none"
  readonly lines?: 1 | 2
  readonly trailing?: boolean
  readonly className?: string
}

/**
 * A list row: optional leading glyph, one or two text lines, optional trailing
 * control. This is the shape of a conversation row, a model row, a server row.
 */
export function SkeletonRow({
  leading = "avatar",
  lines = 2,
  trailing = false,
  className,
}: SkeletonRowProps) {
  return (
    <div className={cn("flex min-w-0 items-center gap-3", className)}>
      {leading === "avatar" ? <SkeletonAvatar size="sm" /> : null}
      {leading === "tile" ? <SkeletonTile size="sm" /> : null}
      <span className="flex min-w-0 flex-1 flex-col gap-2">
        <Skeleton className="h-3 rounded-[var(--cv-radius-control)]" width="58%" />
        {lines === 2 ? <Skeleton className="h-3 rounded-[var(--cv-radius-control)]" width="34%" /> : null}
      </span>
      {trailing ? <Skeleton className="h-6 w-16 shrink-0 rounded-[var(--cv-radius-control)]" /> : null}
    </div>
  )
}

/* ────────────────────────────────────────────────────────────── table rows */

export function SkeletonTableRows({
  rows = 4,
  columns = 3,
  className,
}: {
  readonly rows?: number
  readonly columns?: number
  readonly className?: string
}) {
  const rowCount = boneCount(rows)
  const columnCount = boneCount(columns)
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {Array.from({ length: rowCount }, (_, rowIndex) => (
        <div key={rowIndex} className="flex min-w-0 items-center gap-3">
          {Array.from({ length: columnCount }, (_, columnIndex) => (
            <Skeleton
              key={columnIndex}
              className="h-3 flex-1 rounded-[var(--cv-radius-control)]"
              // The first column is the identifier and reads longer than the
              // rest; equal columns look like a spreadsheet, not like data.
              width={columnIndex === 0 ? undefined : "70%"}
            />
          ))}
        </div>
      ))}
    </div>
  )
}

/* ──────────────────────────────────────────────────────────── form shapes */

/**
 * Title + description on the left, a control on the right — the shape every
 * settings row in this product uses.
 */
export function SkeletonSettingsRow({
  control = "switch",
  className,
}: {
  readonly control?: "switch" | "button" | "input" | "none"
  readonly className?: string
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center justify-between gap-4 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-3",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-2">
        <Skeleton className="h-3 rounded-[var(--cv-radius-control)]" width="38%" />
        <Skeleton className="h-3 rounded-[var(--cv-radius-control)]" width="66%" />
      </span>
      {control === "switch" ? <Skeleton className="h-6 w-10 shrink-0 rounded-full" /> : null}
      {control === "button" ? <Skeleton className="h-8 w-20 shrink-0 rounded-[var(--cv-radius-control)]" /> : null}
      {control === "input" ? <Skeleton className="h-8 w-40 shrink-0 rounded-[var(--cv-radius-control)]" /> : null}
    </div>
  )
}
