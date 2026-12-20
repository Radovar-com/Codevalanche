"use client"

import {
  boneCount,
  Skeleton,
  SkeletonRegion,
  SkeletonRow,
  SkeletonSettingsRow,
  SkeletonText,
} from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

/**
 * The named loading SHAPES of the platform.
 *
 * `components/ui/skeleton.tsx` supplies the bones; this file supplies the
 * shapes those bones make on the surfaces that actually exist — a settings
 * section, a conversation list, a model library, a provider list, an
 * automations list, a local-server scan, a transcript.
 *
 * They live in one file on purpose. The defect this whole lane exists to fix is
 * that every surface invented its own loading treatment, so the fix cannot be a
 * primitive plus seven fresh inventions. A surface asks for its shape by name;
 * the shape is defined once and can be corrected once.
 *
 * Every shape takes its `label` from the caller, because the caller is the one
 * holding the localization bundle. Nothing in this file contains user-facing
 * copy.
 */

/* ───────────────────────────────────────────────────────────────── settings */

/**
 * A deferred settings tab before its chunk lands.
 *
 * Replaces a centred "Loading X settings" line in a 160 px empty box. The box
 * was honest about waiting and dishonest about the shape: what arrived was a
 * heading, a description and a column of rows, and the tab visibly jumped.
 */
export function CodevalancheSettingsSectionSkeleton(input: {
  readonly label: string
  readonly rows?: number
  readonly className?: string
}) {
  const rows = boneCount(input.rows ?? 3)
  return (
    <SkeletonRegion
      label={input.label}
      data-testid="codevalanche-settings-section-skeleton"
      className={cn(
        "flex min-h-40 flex-col gap-4 rounded-[var(--cv-radius-surface)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] p-4",
        input.className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-2">
        <Skeleton className="h-4 rounded-[var(--cv-radius-control)]" width="34%" />
        <Skeleton className="h-3 rounded-[var(--cv-radius-control)]" width="58%" />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        {Array.from({ length: rows }, (_, index) => (
          <SkeletonSettingsRow key={index} control={index === rows - 1 ? "button" : "switch"} />
        ))}
      </div>
    </SkeletonRegion>
  )
}

/**
 * The desktop-settings surface while its first read is in flight. Same shape as
 * the settled surface: a status strip, then rows.
 */
export function CodevalancheSettingsSurfaceSkeleton(input: {
  readonly label: string
  readonly className?: string
}) {
  return (
    <SkeletonRegion
      label={input.label}
      data-testid="codevalanche-settings-surface-skeleton"
      className={cn("flex flex-col gap-2", input.className)}
    >
      <div className="flex min-w-0 items-center gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] p-4">
        <Skeleton className="size-[var(--cv-icon)] shrink-0 rounded-full" />
        <Skeleton className="h-3.5 rounded-[var(--cv-radius-control)]" width="42%" />
      </div>
      <SkeletonSettingsRow control="switch" />
      <SkeletonSettingsRow control="input" />
    </SkeletonRegion>
  )
}

/**
 * A provider/API-key list. One bone row per provider the surface already knows
 * it will render, so the count is right before the data arrives and the list
 * does not grow under the pointer.
 */
export function CodevalancheProviderRowsSkeleton(input: {
  readonly label: string
  readonly rows: number
  readonly className?: string
}) {
  const rows = boneCount(input.rows)
  return (
    <SkeletonRegion
      label={input.label}
      data-testid="codevalanche-provider-rows-skeleton"
      className={cn("grid gap-2", input.className)}
    >
      {Array.from({ length: rows }, (_, index) => (
        <SkeletonSettingsRow key={index} control="button" className="py-2" />
      ))}
    </SkeletonRegion>
  )
}

/* ───────────────────────────────────────────────────────────── local models */

/**
 * The Local Models library during the first status read.
 *
 * This is the 15-second "Preparing local AI…" spinner from the round-8 report.
 * The wait itself is a cold engine-control spawn and is not this lane's to
 * shorten — but a dashed empty box with one spinner in it reads as "nothing is
 * here", which is precisely the false claim the surrounding comment in
 * `CodevalancheDesktopSettingsLocalAiSection.tsx` says told the owner his
 * installed models were gone. Model-row-shaped bones say "models, not read
 * yet".
 */
export function CodevalancheLocalModelsSkeleton(input: {
  readonly label: string
  readonly rows?: number
  readonly className?: string
}) {
  const rows = boneCount(input.rows ?? 3)
  return (
    <SkeletonRegion
      label={input.label}
      data-testid="codevalanche-local-models-skeleton"
      className={cn("flex min-w-0 flex-col gap-2", input.className)}
    >
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="min-w-0 rounded-[var(--cv-radius-panel)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-4 py-3"
        >
          <SkeletonRow leading="tile" lines={2} trailing />
        </div>
      ))}
    </SkeletonRegion>
  )
}

/* ──────────────────────────────────────────────────────────────── the shell */

/**
 * The sidebar conversation list. Rows are one line, indented like a real
 * conversation row, with a deliberately varied width so the block does not read
 * as a table.
 */
export function CodevalancheConversationListSkeleton(input: {
  readonly label: string
  readonly rows?: number
  readonly className?: string
  readonly testId?: string
}) {
  const rows = boneCount(input.rows ?? 5)
  // Fixed, not random: a skeleton that reshuffles on every render is a second
  // animation nobody asked for, and it makes the markup untestable.
  const widths = ["78%", "56%", "68%", "44%", "72%", "50%"]
  return (
    <SkeletonRegion
      label={input.label}
      data-testid={input.testId ?? "codevalanche-conversation-list-skeleton"}
      className={cn("flex flex-col gap-2 px-2 py-1", input.className)}
    >
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-4 rounded-[var(--cv-radius-control)]" width={widths[index % widths.length]} />
      ))}
    </SkeletonRegion>
  )
}

/**
 * The automations list inside its dialog. The round-8 report timed that dialog
 * at over three seconds to open with nothing but a spinner in it.
 */
export function CodevalancheAutomationListSkeleton(input: {
  readonly label: string
  readonly rows?: number
  readonly className?: string
}) {
  const rows = boneCount(input.rows ?? 3)
  return (
    <SkeletonRegion
      label={input.label}
      data-testid="codevalanche-automation-list-skeleton"
      className={cn("space-y-2", input.className)}
    >
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="min-w-0 rounded-[var(--cv-radius-surface)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] p-4"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Skeleton className="h-3.5 rounded-[var(--cv-radius-control)]" width="30%" />
            <Skeleton className="h-4 w-16 shrink-0 rounded-full" />
          </div>
          <Skeleton className="mt-2 h-3 rounded-[var(--cv-radius-control)]" width="52%" />
          <Skeleton className="mt-2 h-3 rounded-[var(--cv-radius-control)]" width="38%" />
        </div>
      ))}
    </SkeletonRegion>
  )
}

/** The browser panel's local-server scan. */
export function CodevalancheLocalServersSkeleton(input: {
  readonly label: string
  readonly rows?: number
  readonly className?: string
}) {
  const rows = boneCount(input.rows ?? 3)
  return (
    <SkeletonRegion
      label={input.label}
      data-testid="codevalanche-local-servers-skeleton"
      className={cn("flex min-w-0 flex-col gap-2 px-1 py-2", input.className)}
    >
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="min-w-0 rounded-[var(--cv-radius-panel)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-3 py-2"
        >
          <SkeletonRow leading="tile" lines={2} />
        </div>
      ))}
    </SkeletonRegion>
  )
}

/**
 * The chat transcript while the deferred mount is still waiting.
 *
 * Alternating side alignment, because a transcript is not a stack of identical
 * blocks — it is a conversation, and a ghost that ignores that reads as a
 * loading table.
 */
export function CodevalancheTranscriptSkeleton(input: {
  readonly label: string
  readonly turns?: number
  readonly className?: string
  readonly testId?: string
}) {
  const turns = boneCount(input.turns ?? 3)
  return (
    <SkeletonRegion
      label={input.label}
      data-testid={input.testId ?? "codevalanche-transcript-skeleton"}
      className={cn("flex min-h-24 flex-col gap-4 py-2", input.className)}
    >
      {Array.from({ length: turns }, (_, index) => {
        const fromUser = index % 2 === 0
        return (
          <div
            key={index}
            className={cn("flex min-w-0 w-full", fromUser ? "justify-end" : "justify-start")}
          >
            <div className={cn("min-w-0", fromUser ? "w-[58%]" : "w-[78%]")}>
              <SkeletonText lines={fromUser ? 1 : 3} lineClassName="h-3" lastLineWidth="46%" />
            </div>
          </div>
        )
      })}
    </SkeletonRegion>
  )
}
