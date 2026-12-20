"use client"

import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"
import { EmptyState } from "@/components/ui/screen-states"

import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { getCodevalancheLocalizationSnapshot } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import Link from "next/link"
import { CodevalancheStudioProjectsActionCard } from "./CodevalancheStudioProjectsActionCard"
import { useMemo, useState } from "react"
import {
  Activity,
  CircleCheck as CheckCircle2,
  ChevronRight,
  ErrorNotice,
  StatusPending,
  CornerDownRight,
  FileText,
  ListChecks,
} from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { SegmentedControl } from "@/components/ui/segmented-control"
import {
  STATUS_TONE_BG_TEXT_STRONG,
  type StatusTone,
} from "@/lib/ui/status-tone-styles"
import type {
  CodevalancheWorkspaceActivityLedgerEntry,
  CodevalancheWorkspaceActivityLedgerReport,
  CodevalancheWorkspaceActivityLedgerStatus,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { parseCodevalancheWorkspaceCoordinationActivitySummary } from "@/lib/codevalanche/workspace/workspaceAgentCoordinationRecovery.ts"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute"
import {
  splitTranscriptItemsByBudget,
} from "@/app/studio/_components/transcript/toolCallGrouping.ts"
import {
  EMPTY_TRANSCRIPT_DISCLOSURE_STATE,
  resolveToolGroupDisclosure,
  toggleGroupDisclosure,
} from "@/app/studio/_components/transcript/disclosureState.ts"
import {
  groupActivityLedgerEntries,
  reconcileActivityLedgerDisclosure,
  type GroupedActivityLedgerEntries,
} from "@/app/studio/_components/codevalancheStudioActivityLedgerGroupingModel"
import { useListWindow } from "@/hooks/useListWindow"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import type { CodevalancheTimestampFormat } from "@/lib/ui/theme-state.ts"
import { getCodevalancheTimestampFormatOptions } from "@/app/studio/_components/codevalancheStudioChatTimelineFormat.ts"
export type AgentActivityLedgerFilter = "all" | "coordination" | "recovery" | "hunks"
type AgentActivityLedgerFilterSummary = {
  count: number
  hunkSnapshotCount: number
}

// First-paint estimate only (V-304). Every mounted row reports its real height
// back, so this decides how the scrollbar looks before measurement lands, not
// where any row is drawn. `space-y-2` is the 8px gap between items.
const AGENT_ACTIVITY_LEDGER_ESTIMATED_ROW_HEIGHT_PX = 72
const AGENT_ACTIVITY_LEDGER_ROW_GAP_PX = 8

const AGENT_ACTIVITY_LEDGER_FILTERS: Array<{ id: AgentActivityLedgerFilter; labelKey: CodevalancheStudioLocaleKey }> = [
  { id: "all", labelKey: "studio.remaining.ledger.filter.all" },
  { id: "coordination", labelKey: "studio.remaining.ledger.filter.paused" },
  { id: "recovery", labelKey: "studio.remaining.ledger.filter.recovery" },
  { id: "hunks", labelKey: "studio.remaining.ledger.filter.hunks" },
]

export function AgentActivityLedger({ report, conversationId }: {
  report: CodevalancheWorkspaceActivityLedgerReport
  /** The conversation this ledger is being read in; kept by every file link. */
  conversationId: string | null
}) {
  const { state: appearanceState } = useCodevalancheAppearance()
  const { translator } = useCodevalancheStudioLocalization()
  const [activityFilter, setActivityFilter] = useState<AgentActivityLedgerFilter>("all")
  // Two axes, not one: VISIBILITY (is the group open) and DETAIL (is a call's
  // payload expanded). A raw Set of ids only models the first, and it collapses
  // an open group the moment a re-derivation renames it.
  const [disclosure, setDisclosure] = useState(EMPTY_TRANSCRIPT_DISCLOSURE_STATE)
  // The budget bounds the FIRST render of a long session; it never decides what
  // exists. "Show older" reveals the remainder, so no activity is reachable only
  // by reading the database.
  const [showOlder, setShowOlder] = useState(false)
  const filterSummaries = useMemo(() => buildAgentActivityLedgerFilterSummaries(report.entries), [report.entries])
  const filteredEntries = useMemo(
    () => filterAgentActivityLedgerEntries(report.entries, activityFilter),
    [report.entries, activityFilter],
  )
  // Fold runs of settled tool calls before applying the row budget. A folded run
  // costs one slot and keeps every entry reachable, and failures/warnings never
  // fold, so they still compete for slots on their own.
  // Memoized because the reconciliation below compares this object against the
  // previous render's: rebuilding it every render would make every render look
  // like a re-derivation.
  const grouped = useMemo(() => groupActivityLedgerEntries(filteredEntries), [filteredEntries, translator])
  // Loading older history changes a group's id. Carrying expansion by row
  // membership is what stops the transcript closing itself under the reader.
  const [previousGrouped, setPreviousGrouped] = useState<GroupedActivityLedgerEntries | null>(null)
  if (previousGrouped !== grouped) {
    setPreviousGrouped(grouped)
    setDisclosure((current) => reconcileActivityLedgerDisclosure(current, previousGrouped, grouped))
  }
  const budget = useMemo(() => splitTranscriptItemsByBudget(
    grouped.items,
    AGENT_ACTIVITY_LEDGER_VISIBLE_ITEM_LIMIT,
  ), [grouped.items])
  const items = showOlder ? grouped.items : budget.visible
  // Counted in ENTRIES, not items: a folded group is one item but many entries,
  // so counting items here would under-report what "Show older" reveals.
  const olderEntryCount = budget.deferredRowCount
  // "Show older" is the only thing standing between this list and every item a
  // long session produced; once it is on, the budget stops bounding anything.
  // `measured`, not `uniform`: a folded tool group, an expanded one and a plain
  // entry are three different heights, and an expanded group's height changes
  // as the reader opens it. Measurement is the only honest contract here.
  const itemWindow = useListWindow({
    items,
    getKey: (item) =>
      item.type === "row"
        ? grouped.rowKeyByRowId.get(item.row.id) ?? item.row.id
        : item.groupId,
    mode: "measured",
    rowHeightPx: AGENT_ACTIVITY_LEDGER_ESTIMATED_ROW_HEIGHT_PX,
    gapPx: AGENT_ACTIVITY_LEDGER_ROW_GAP_PX,
  })
  const status = deriveLedgerReportStatus(report)
  const totalHunkSnapshotCount = filterSummaries.all.hunkSnapshotCount

  return (
    <section
      className="rounded-[var(--cv-radius-surface)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-3 shadow-sm"
      aria-label={studioT("studio.remaining.agentActivityLedger")}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex size-[var(--cv-control-sm)] shrink-0 items-center justify-center rounded-full bg-[var(--cv-surface-raised)] text-[var(--codevalanche-neutral-600)]">
            <Activity className="size-[var(--cv-icon)]" />
          </span>
          <div className="min-w-0">
            <p className="truncate text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
              {studioT("studio.remaining.agentActivity")}
            </p>
            <p className="truncate text-platform-caption text-[var(--cv-fg-muted)]">
              <span className="cv-value inline-block" data-testid="agent-activity-ledger-counts" key={`${report.summary.agentRunCount}:${report.summary.toolCallCount}:${totalHunkSnapshotCount}`}>
                {studioT("studio.remaining.ledger.agentRunCount", { count: report.summary.agentRunCount })}
                {" · "}
                {studioT("studio.remaining.ledger.toolCallCount", { count: report.summary.toolCallCount })}
                {totalHunkSnapshotCount > 0 ? ` · ${formatHunkSnapshotCount(totalHunkSnapshotCount)}` : ""}
              </span>
            </p>
          </div>
        </div>
        <LedgerStatusPill status={status} />
      </div>

      <SegmentedControl
        value={activityFilter}
        onValueChange={setActivityFilter}
        ariaLabel={studioT("studio.remaining.agentActivity")}
        className="mt-3 max-w-full flex-wrap"
        options={AGENT_ACTIVITY_LEDGER_FILTERS.map((filter) => {
          const filterSummary = filterSummaries[filter.id]
          return {
            value: filter.id,
            label: <span className="inline-flex items-center gap-2">
              <span>{studioT(filter.labelKey)}</span>
              <span className="rounded-full bg-[var(--cv-surface)] px-2 text-platform-caption font-semibold text-[var(--cv-fg-muted)]">
                {filterSummary.count}
              </span>
              {filter.id !== "hunks" && filterSummary.hunkSnapshotCount > 0 ? (
                <span
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--codevalanche-neutral-900)] px-2 text-platform-caption font-semibold text-[var(--cv-accent-contrast)]"
                  title={formatHunkSnapshotCount(filterSummary.hunkSnapshotCount)}
                >
                  <ListChecks className="size-[var(--cv-icon)]" />
                  {filterSummary.hunkSnapshotCount}
                </span>
              ) : null}
            </span>,
          }
        })}
      />

      {items.length > 0 ? (
        <div
          // Only a ledger past the row threshold gets its own scroll region.
          // Below it, this wrapper is inert and the list renders exactly as it
          // did before windowing existed.
          className={itemWindow.window.windowed ? "mt-3 max-h-[70vh] overflow-y-auto" : undefined}
          data-testid="agent-activity-ledger-viewport"
          data-windowed={itemWindow.window.windowed ? "true" : "false"}
          {...itemWindow.viewportProps}
        >
        <ol
          className={itemWindow.window.windowed ? "space-y-2" : "mt-3 space-y-2"}
          style={
            itemWindow.window.windowed
              ? {
                  paddingTop: itemWindow.window.topPadPx,
                  paddingBottom: itemWindow.window.bottomPadPx,
                }
              : undefined
          }
        >
          {itemWindow.rows.map(({ item, index, key }) => {
            if (item.type === "row") {
              const entry = grouped.entriesById.get(item.row.id)
              if (!entry) return null
              return (
                <AgentActivityLedgerEntry
                  key={key}
                  rowRef={itemWindow.measureRow(index)}
                  entry={entry}
                  conversationId={conversationId}
                  timestampFormat={appearanceState.timestampFormat}
                />
              )
            }
            const resolved = resolveToolGroupDisclosure(disclosure, item)
            const expanded = resolved.disclosure === "expanded"
            return (
              <li key={key} ref={itemWindow.measureRow(index)} className="space-y-2">
                <Button
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  aria-expanded={expanded}
                  // A group held open by the fail-visible rule has no usable
                  // collapse control; saying otherwise offers a control that
                  // does nothing.
                  disabled={resolved.forced}
                  data-testid="agent-activity-ledger-tool-group"
                  onClick={() =>
                    setDisclosure((current) => toggleGroupDisclosure(current, item.groupId))
                  }
                  className="cv-ledger-disclosure grid w-full grid-cols-[1.25rem_minmax(0,1fr)] gap-2 rounded-[var(--cv-radius-control)] text-start ui-hover-surface"
                >
                  <span className="mt-1 inline-flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)]">
                    <ChevronRight
                      className={`cv-ledger-chevron size-[var(--cv-icon)] ${expanded ? "rotate-90" : "rtl:rotate-180"}`}
                    />
                  </span>
                  <span className="min-w-0 border-b border-[var(--cv-border-subtle)] pb-2">
                    <span className="block truncate text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
                      {item.summary.label}
                    </span>
                    <span className="mt-1 block truncate text-platform-caption text-[var(--codevalanche-neutral-600)]">
                      {formatToolGroupSummaryParts(item.summary.parts)}
                    </span>
                  </span>
                </Button>
                {expanded ? (
                  <ol className="cv-surface-enter space-y-2 ps-[calc(var(--cv-icon-lg)+var(--cv-space-2))]">
                    {item.rows.map((row) => {
                      const entry = grouped.entriesById.get(row.id)
                      if (!entry) return null
                      return (
                        <AgentActivityLedgerEntry
                          key={grouped.rowKeyByRowId.get(row.id) ?? row.id}
                          entry={entry}
                          conversationId={conversationId}
                          timestampFormat={appearanceState.timestampFormat}
                        />
                      )
                    })}
                  </ol>
                ) : null}
              </li>
            )
          })}
        </ol>
        </div>
      ) : (
        <EmptyState message={studioT("studio.remaining.noMatchingActivity")} actionLabel={studioT("studio.core.clear")} onAction={() => setActivityFilter("all")} />
      )}

      {/* The budget defers old activity; it never discards it. */}
      {olderEntryCount > 0 ? (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-expanded={showOlder}
          data-testid="agent-activity-ledger-show-older"
          onClick={() => setShowOlder((current) => !current)}
          className="mt-2 inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] transition ui-hover-surface hover:text-[var(--codevalanche-neutral-900)]"
        >
          {showOlder
            ? studioT("studio.remaining.showFewer")
            : studioT("studio.remaining.ledger.showOlderCount", { count: olderEntryCount })}
        </Button>
      ) : null}
    </section>
  )
}

const AGENT_ACTIVITY_LEDGER_VISIBLE_ITEM_LIMIT = 8

function formatToolGroupSummaryParts(
  parts: readonly { label: string; count: number }[],
): string {
  return parts.map((part) => `${part.label} ×${part.count}`).join(" · ")
}

function buildAgentActivityLedgerFilterSummaries(
  entries: CodevalancheWorkspaceActivityLedgerReport["entries"],
): Record<AgentActivityLedgerFilter, AgentActivityLedgerFilterSummary> {
  return {
    all: summarizeAgentActivityLedgerFilter(entries, "all"),
    coordination: summarizeAgentActivityLedgerFilter(entries, "coordination"),
    recovery: summarizeAgentActivityLedgerFilter(entries, "recovery"),
    hunks: summarizeAgentActivityLedgerFilter(entries, "hunks"),
  }
}

function summarizeAgentActivityLedgerFilter(
  entries: CodevalancheWorkspaceActivityLedgerReport["entries"],
  filter: AgentActivityLedgerFilter,
): AgentActivityLedgerFilterSummary {
  const filteredEntries = filterAgentActivityLedgerEntries(entries, filter)
  return {
    count: filteredEntries.length,
    hunkSnapshotCount: countLedgerHunkSnapshotEntries(filteredEntries),
  }
}

export function filterAgentActivityLedgerEntries(
  entries: CodevalancheWorkspaceActivityLedgerReport["entries"],
  filter: AgentActivityLedgerFilter,
) {
  if (filter === "recovery") {
    return entries.filter((entry) => entry.title.startsWith("Recovery:"))
  }
  if (filter === "coordination") {
    return entries.filter((entry) => entry.title === "Workspace revision advisory")
  }
  if (filter === "hunks") {
    return entries.filter((entry) => hasLedgerHunkSnapshot(entry))
  }
  return entries
}

function countLedgerHunkSnapshotEntries(entries: CodevalancheWorkspaceActivityLedgerReport["entries"]) {
  return entries.filter((entry) => hasLedgerHunkSnapshot(entry)).length
}

function hasLedgerHunkSnapshot(entry: CodevalancheWorkspaceActivityLedgerEntry) {
  return (entry.coordinationFileDiffs?.length || 0) > 0
}

function formatHunkSnapshotCount(count: number) {
  return studioT("studio.remaining.ledger.hunkSnapshotCount", { count })
}

function AgentActivityLedgerEntry({
  entry,
  conversationId,
  timestampFormat,
  rowRef,
}: {
  entry: CodevalancheWorkspaceActivityLedgerEntry
  /** The conversation this ledger row is being read in; kept by its file link. */
  conversationId: string | null
  timestampFormat: CodevalancheTimestampFormat
  /**
   * Set only by the windowed top-level list, which needs this row's real
   * height. Rows nested inside an expanded tool group are not windowed and
   * pass nothing, so their height is already inside their parent's.
   */
  rowRef?: (element: HTMLLIElement | null) => void
}) {
  const Icon = getLedgerEntryIcon(entry)
  const tone = getLedgerStatusTone(entry.status)
  const timeLabel = formatLedgerTime(entry.createdAt, timestampFormat)
  if (entry.projectsAction) return <li ref={rowRef} data-testid="agent-activity-ledger-entry" data-entry-id={entry.id}>
    <CodevalancheStudioProjectsActionCard action={entry.projectsAction} workspaceId={entry.workspaceId} timestamp={timeLabel} />
  </li>
  const recoveryLinks = buildLedgerRecoveryDeepLinks(entry)
  const coordinationFileDiffs = entry.coordinationFileDiffs || []
  const hunkSnapshotId = getLedgerHunkSnapshotId(entry.id)
  const hasRecoveryActions = Boolean(recoveryLinks?.primaryPath || coordinationFileDiffs.length > 0)

  return (
    <li
      ref={rowRef}
      className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-2"
      data-testid="agent-activity-ledger-entry"
      data-entry-id={entry.id}
    >
      <span data-testid="agent-activity-ledger-entry-icon" className={`mt-1 inline-flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full ${tone === "neutral" ? "bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)]" : STATUS_TONE_BG_TEXT_STRONG[tone]}`}>
        <Icon className="size-[var(--cv-icon)]" />
      </span>
      <div className="min-w-0 border-b border-[var(--cv-border-subtle)] pb-2 last:border-b-0 last:pb-0">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
              {entry.title}
            </p>
            <p className="mt-1 line-clamp-2 text-platform-caption text-[var(--codevalanche-neutral-600)]">
              {entry.summary}
            </p>
          </div>
          <span
            className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]"
            title={formatLedgerTimestamp(entry.createdAt, timestampFormat)}
          >
            {timeLabel}
          </span>
        </div>

        {entry.details.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {entry.details.slice(0, 4).map((detail) => (
              <span
                key={`${entry.id}:${detail.label}`}
                className="inline-flex max-w-full items-center gap-1 rounded-full bg-[var(--cv-surface-raised)] px-2 py-0 text-platform-caption font-medium text-[var(--codevalanche-neutral-600)]"
                title={`${detail.label}: ${detail.value}`}
              >
                <span className="shrink-0 text-[var(--cv-fg-muted)]">{detail.label}</span>
                <span className="truncate text-[var(--codevalanche-neutral-700)]">{detail.value}</span>
              </span>
            ))}
          </div>
        ) : null}

        {entry.changedPaths.length > 0 ? (
          <p className="mt-1 truncate text-platform-caption text-[var(--ui-text-placeholder)]">
            {entry.changedPaths.slice(0, 3).join(", ")}
            {entry.changedPaths.length > 3 ? ` +${entry.changedPaths.length - 3}` : ""}
          </p>
        ) : null}

        {hasRecoveryActions ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryLinks?.primaryPath ? (
              <Link
                href={buildStudioCodePathHref(entry.workspaceId, conversationId, recoveryLinks.primaryPath)}
                className="inline-flex h-[var(--cv-control-sm)] max-w-full items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] transition ui-hover-surface hover:text-[var(--codevalanche-neutral-900)]"
                title={recoveryLinks.primaryPath}
              >
                <FileText className="size-[var(--cv-icon)] shrink-0" />
                <span className="truncate">{studioT("studio.core.openPath")}</span>
              </Link>
            ) : null}
            {coordinationFileDiffs.length > 0 ? (
              <a
                href={`#${hunkSnapshotId}`}
                className="inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] transition ui-hover-surface hover:text-[var(--codevalanche-neutral-900)]"
              >
                <ListChecks className="size-[var(--cv-icon)]" />
                {studioT("studio.core.hunks")}
              </a>
            ) : null}
          </div>
        ) : null}

        {coordinationFileDiffs.length > 0 ? (
          <LedgerHunkSnapshot id={hunkSnapshotId} files={coordinationFileDiffs} />
        ) : null}
      </div>
    </li>
  )
}

function buildLedgerRecoveryDeepLinks(entry: CodevalancheWorkspaceActivityLedgerEntry) {
  if (!isCoordinationActivityLedgerEntry(entry)) return null

  const details = parseCodevalancheWorkspaceCoordinationActivitySummary(entry.summary)
  const primaryPath = details.primaryPath || entry.changedPaths[0] || null
  if (!details.promptPreview && !primaryPath) return null

  return {
    promptPreview: details.promptPreview,
    primaryPath,
  }
}

function isCoordinationActivityLedgerEntry(entry: CodevalancheWorkspaceActivityLedgerEntry) {
  return entry.title === "Workspace revision advisory" || entry.title.startsWith("Recovery:")
}

function buildStudioCodePathHref(workspaceId: string, conversationId: string | null, path: string) {
  return buildCodevalancheStudioFileRoute({ workspaceId, conversationId, path, tab: "code" })
}

export function getLedgerHunkSnapshotId(entryId: string) {
  return `ledger-hunks-${entryId.replace(/[^a-z0-9_-]+/gi, "-")}`
}

function LedgerHunkSnapshot({
  id,
  files,
}: {
  id: string
  files: CodevalancheWorkspaceActivityLedgerEntry["coordinationFileDiffs"]
}) {
  return (
    <details
      id={id}
      className="mt-2 scroll-mt-8 overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-platform-caption"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2 py-2 font-semibold text-[var(--codevalanche-neutral-700)] marker:hidden">
        <ListChecks className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
        {studioT("studio.remaining.savedHunkSnapshot")}
      </summary>
      <div className="divide-y divide-[var(--cv-border-subtle)] border-t border-[var(--cv-border-subtle)]">
        {files.slice(0, 2).map((file) => (
          <div data-diff-group key={file.path} className="px-2 py-2">
            <p className="truncate font-mono text-platform-caption font-semibold text-[var(--codevalanche-neutral-800)]" title={file.path}>
              {file.path}
            </p>
            {file.hunks.slice(0, 1).map((hunk) => (
              <div key={`${file.path}-${hunk.header}`} className="mt-2 overflow-hidden rounded-[var(--cv-radius-control)] bg-[var(--ui-code-bg)] text-[var(--ui-code-fg)]">
                <p className="truncate border-b border-white/10 px-2 py-1 font-mono text-platform-caption text-[var(--ui-code-muted)]">
                  {hunk.header}
                </p>
                <CodevalancheStudioDiff path={file.path} header={hunk.header} lines={hunk.lines.slice(0, 8).map(line => ({type: line.type, value: line.content}))} truncated />
              </div>
            ))}
          </div>
        ))}
      </div>
    </details>
  )
}

function getLedgerStatusTone(status: CodevalancheWorkspaceActivityLedgerStatus): StatusTone {
  return status === "blocked"
    ? "danger"
    : status === "warn"
      ? "warning"
      : status === "pass"
        ? "success"
        : "neutral"
}

function LedgerStatusPill({ status }: { status: CodevalancheWorkspaceActivityLedgerStatus }) {
  const tone = getLedgerStatusTone(status)

  return (
    <span data-testid="agent-activity-ledger-status" key={status} className={`cv-value rounded-full px-2 py-1 text-xs font-semibold ${STATUS_TONE_BG_TEXT_STRONG[tone]}`}>
      {status}
    </span>
  )
}

function deriveLedgerReportStatus(
  report: CodevalancheWorkspaceActivityLedgerReport,
): CodevalancheWorkspaceActivityLedgerStatus {
  if (report.summary.blockedCount > 0) {
    return "blocked"
  }
  if (report.summary.warningCount > 0) {
    return "warn"
  }
  if (report.entries.length > 0) {
    return "pass"
  }
  return "neutral"
}

function getLedgerEntryIcon(entry: CodevalancheWorkspaceActivityLedgerEntry) {
  if (entry.status === "blocked" || entry.status === "warn") {
    return ErrorNotice
  }
  if (entry.status === "pass") {
    return CheckCircle2
  }
  if (entry.kind === "tool_call") {
    return CornerDownRight
  }
  return StatusPending
}

function formatLedgerTimestamp(value: string, timestampFormat: CodevalancheTimestampFormat) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }

  return new Intl.DateTimeFormat(getCodevalancheLocalizationSnapshot().translator.formattingLocale, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    ...getCodevalancheTimestampFormatOptions(timestampFormat, true),
  }).format(date)
}

function formatLedgerTime(value: string, timestampFormat: CodevalancheTimestampFormat) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return ""
  }

  return new Intl.DateTimeFormat(
    getCodevalancheLocalizationSnapshot().translator.formattingLocale,
    getCodevalancheTimestampFormatOptions(timestampFormat, false),
  ).format(date)
}
