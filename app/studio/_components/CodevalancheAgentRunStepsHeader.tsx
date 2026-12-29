"use client"

import { useId, useState, useSyncExternalStore, type ReactNode } from "react"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { Button } from "@/components/ui/button"
import { Warning } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/**
 * The header of a turn's steps: one quiet line that says what is inside --
 * "Worked for 2m 47s · Ran 4 commands and read 3 files", or, while the turn
 * runs, "Ran 2 commands" -- with the chevron after the words (owner, 11 Oct
 * 2026, "like Claude desktop").
 *
 * FOLDED BY DEFAULT, per run. A running turn's steps used to open on their own
 * (9 Oct); now every group starts folded, and a group a person opened stays
 * open while the run streams and when it ends -- the choice is kept per run
 * id, so a remount (a timeline re-keyed under the stream) cannot fold it back.
 * Nothing is persisted: after a reload every group is folded again.
 *
 * The button's classes are the c03 disclosure's own, so its resting geometry
 * is unchanged (`codevalanche-helper-action-conformance-mounted.test.mts`).
 */

const DISCLOSURE_BUTTON_CLASS = "cv-text-target inline-flex max-w-full items-center gap-1 rounded-[var(--cv-radius-control)] text-platform-caption leading-[1.5] tabular-nums text-[var(--cv-fg-muted)] transition hover:text-[var(--codevalanche-neutral-900)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--codevalanche-brand-primary)]"
const MAX_REMEMBERED_RUNS = 64
const expandedRuns = new Map<string, boolean>()

/** Whether a person opened this run's steps in this session; folded until they do. */
export function readCodevalancheAgentRunStepsExpanded(runId: string): boolean {
  return expandedRuns.get(runId) ?? false
}

const expandedListeners = new Set<() => void>()

export function rememberCodevalancheAgentRunStepsExpanded(runId: string, expanded: boolean): void {
  expandedRuns.delete(runId)
  expandedRuns.set(runId, expanded)
  if (expandedRuns.size > MAX_REMEMBERED_RUNS) expandedRuns.delete(expandedRuns.keys().next().value!)
  for (const listener of expandedListeners) listener()
}

function subscribeExpanded(listener: () => void): () => void {
  expandedListeners.add(listener)
  return () => { expandedListeners.delete(listener) }
}

/**
 * Plan in chat 2.2 (Maintainer, 7 Dec 2026): the running turn's status line opens
 * the steps list under it, and the list itself has no header of its own, so
 * the line and the list read the same per-run choice.
 */
export function useCodevalancheAgentRunStepsExpanded(runId: string | null): boolean {
  return useSyncExternalStore(
    subscribeExpanded,
    () => (runId ? readCodevalancheAgentRunStepsExpanded(runId) : false),
    () => false,
  )
}

export function AgentRunStepsToggle({
  expanded,
  regionId,
  onToggle,
  children,
}: {
  expanded: boolean
  regionId: string
  onToggle: () => void
  /** What the steps did; the chevron follows it. */
  children: ReactNode
}) {
  // The line is as tall as its text with or without the toggle, so the answer under it starts at the same distance
  // and a summary that wraps pushes the answer down instead of covering it; the 24px target is laid over the text
  // (`cv-text-target`), not added to the line.
  return (
    <div className="flex min-h-[1lh] min-w-0 items-start text-platform-caption leading-[1.5]">
    <Button variant="native" size="unstyled"
      type="button"
      data-testid="codevalanche-agent-run-steps-toggle"
      aria-expanded={expanded}
      aria-controls={regionId}
      title={studioT(expanded ? "studio.steps.hide" : "studio.steps.show")}
      onClick={onToggle}
      className={DISCLOSURE_BUTTON_CLASS}
    >
      {children}
      <DisclosureChevron open={expanded} />
    </Button>
    </div>
  )
}

/** Keep the warning in the timeline and the original text selectable when opened. */
export function AgentRunWarningDisclosure({ text }: { text: string }) {
  const [openText, setOpenText] = useState<string | null>(null)
  const open = openText === text
  const regionId = useId()
  return (
    <li data-testid="codevalanche-agent-run-warning" className="min-w-0 text-platform-caption leading-normal">
      <Button variant="native" size="unstyled" type="button" data-step-row=""
        aria-expanded={open} aria-controls={regionId} onClick={() => setOpenText(open ? null : text)}
        className="ui-hover-surface flex w-full items-start gap-2 rounded-[var(--cv-radius-control)] px-2 py-1 text-start"
      >
        <Warning aria-hidden="true" className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
        <span className="shrink-0 font-medium text-[var(--cv-warning)]">{studioT("studio.steps.warning")}</span>
        {open ? null : <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere] text-[var(--cv-fg-secondary)]">{text}</span>}
        <DisclosureChevron open={open} size="sm" className="ms-auto mt-1 shrink-0 text-[var(--cv-fg-muted)]" />
      </Button>
      <div id={regionId} hidden={!open} className="ms-6 whitespace-pre-wrap [overflow-wrap:anywhere] px-2 pb-1 text-[var(--cv-fg-secondary)]">
        {open ? text : null}
      </div>
    </li>
  )
}
