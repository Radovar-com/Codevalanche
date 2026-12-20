"use client"
import { DialogSurface } from "@/components/ui/dialog"
import { LoadingState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { useEffect, useId, useRef, useState } from "react"
import { ErrorNotice, ChevronDown, Circle, CircleCheck, StatusWorking, Warning } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import type { CodevalancheStudioRunPlanHudView } from "./codevalancheStudioRunPlanHudModel"

/**
 * The run-plan HUD: a compact pill floating above the composer while the agent
 * works — "Running plan · 5 steps · 3 files changed +120 −45" — that expands into
 * the run's declared plan. The step list renders open circles while the run is in
 * flight (the loop declares steps; it does not report per-step completion) and
 * checked circles once the run completes. Stopping the run stays in the composer
 * (its Stop button) — the panel is read-only so the two controls never compete.
 */
export function CodevalancheStudioRunPlanHud(input: {
  view: CodevalancheStudioRunPlanHudView
}) {
  const [expanded, setExpanded] = useState(false)
  const panelId = `codevalanche-run-plan-hud-panel-${useId()}`
  const pillRef = useRef<HTMLButtonElement>(null)
  const { view } = input

  // Collapse when the view disappears; ordinary received updates keep it open.
  useEffect(() => {
    if (!view.visible) setExpanded(false)
  }, [view.visible])

  if (!view.visible) return null

  return (
    <div className="relative mx-auto w-full max-w-[var(--cv-size-reading-column)] px-3" data-testid="codevalanche-run-plan-hud" onKeyDown={event=>{
      if(event.key === "Escape" && expanded){event.preventDefault();event.stopPropagation();setExpanded(false);pillRef.current?.focus()}
    }}>
      {expanded ? (
        <DialogSurface onClose={()=>setExpanded(false)}><section
          id={panelId}
          role="region"
          aria-label={studioT("studio.core.runPlan")}
          data-testid="codevalanche-run-plan-hud-panel"
          className="cv-surface-enter cv-surface-positioned absolute bottom-full left-1/2 z-30 mb-2 w-[var(--cv-size-run-plan-hud-w)] -translate-x-1/2 overflow-hidden rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] shadow-[var(--shadow-lg)]"
        >
          {view.objective ? (
            <header className="border-b border-[var(--cv-border-subtle)] px-3 py-2">
              <p className="line-clamp-2 text-platform-caption font-medium leading-[1.5] text-[var(--cv-fg-secondary)]">
                {view.objective}
              </p>
            </header>
          ) : null}
          <ul tabIndex={0} className="max-h-[var(--cv-size-run-plan-hud-max-h)] overflow-y-auto p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)] focus-visible:ring-inset">
            {view.steps.map((step) => (
              <li
                key={step.id}
                className="flex items-start gap-2 rounded-md px-2 py-1 text-platform-caption leading-[1.5] text-[var(--cv-fg)]"
              >
                {step.state === "done" ? (
                  <span className="flex h-[1lh] shrink-0 items-center"><CircleCheck className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-success)]" aria-label={studioT("studio.core.done")} /></span>
                ) : (
                  <span className="flex h-[1lh] shrink-0 items-center"><Circle className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-placeholder)]" aria-label={studioT("studio.core.pending")} /></span>
                )}
                <span className="min-w-0">{step.title}</span>
              </li>
            ))}
            {view.steps.length === 0 ? (
              <li className="px-2 py-1 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
                <LoadingState label={studioT("studio.core.waitingForThePlan")} rows={2} />
              </li>
            ) : null}
          </ul>
        </section></DialogSurface>
      ) : null}

      <div className="flex justify-center pb-2">
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          data-state={expanded ? "open" : "closed"}
          ref={pillRef}
          data-testid="codevalanche-run-plan-hud-pill"
          onClick={() => setExpanded((current) => !current)}
          className="relative inline-flex h-[var(--cv-control-md)] max-w-full items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] pe-2 ps-3 text-platform-caption leading-[1.5] text-[var(--cv-fg-secondary)] shadow-[var(--shadow-sm)] transition-colors ui-hover-surface"
        >
          {view.running ? (
            <StatusWorking className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-accent)]" />
          ) : view.tone === "failed" ? (
            <ErrorNotice className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-danger)]" />
          ) : view.tone === "warning" ? (
            <Warning className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
          ) : (
            <CircleCheck className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-success)]" />
          )}
          <span className="truncate font-medium text-[var(--cv-fg)]">{view.headline}</span>
          {view.stepCountLabel ? (
            <>
              <span aria-hidden className="text-[var(--cv-fg-muted)]">·</span>
              <span className="shrink-0">{view.stepCountLabel}</span>
            </>
          ) : null}
          {view.fileSummary ? (
            <>
              <span aria-hidden className="text-[var(--cv-fg-muted)]">·</span>
              <span className="cv-value cv-value-proportional inline-block shrink-0" key={view.fileSummary}>{view.fileSummary}</span>
              {view.addedLineCount > 0 ? (
                <span className="cv-value cv-value-proportional inline-block shrink-0 font-semibold text-[var(--cv-success)]" key={`added-${view.addedLineCount}`}>+{view.addedLineCount}</span>
              ) : null}
              {view.deletedLineCount > 0 ? (
                <span className="cv-value cv-value-proportional inline-block shrink-0 font-semibold text-[var(--cv-danger)]" key={`deleted-${view.deletedLineCount}`}>-{view.deletedLineCount}</span>
              ) : null}
            </>
          ) : null}
          <ChevronDown aria-hidden className="cv-chevron pointer-events-none size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
        </Button>
      </div>
    </div>
  )
}
