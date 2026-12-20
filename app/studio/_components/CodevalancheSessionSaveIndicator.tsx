"use client"

import { translateCodevalancheStudio as studioT, translateCodevalancheStudioMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { ErrorNotice, Users } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { buildCodevalancheSessionSaveIndicatorView } from "@/lib/codevalanche/recovery/sessionRecoveryViewModel.ts"
import type { CodevalancheSessionAutosaveStatus } from "@/lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"

/**
 * The inline "when was this last saved" line under the composer.
 *
 * It renders whatever the coordinator's status actually says. There is no
 * optimistic "Saved" here: the label comes from the last write that reached the
 * disk, so a failing disk shows "Not saved" with the error and the time of the
 * last save that did work, rather than a reassuring tick over lost text.
 */
export function CodevalancheSessionSaveIndicator(props: {
  status: CodevalancheSessionAutosaveStatus
  onRetry: () => void
  onTakeOver: () => void
}) {
  const view = buildCodevalancheSessionSaveIndicatorView({ status: props.status })
  if (!view.label) return null

  return (
    <div
      data-testid="codevalanche-session-save-indicator"
      data-save-state={props.status.state}
      data-tone={view.tone}
      aria-live="polite"
      // The page spacing lives here rather than in a wrapper at the call site,
      // because this component is the only thing that knows whether it renders
      // at all: a wrapper had to guess, and guessed wrong on every silent save.
      className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-2 text-xs text-[var(--cv-fg-secondary)]"
    >
      {view.tone === "danger" ? (
        <ErrorNotice className="size-[var(--cv-icon)] text-[var(--cv-danger)]" aria-hidden />
      ) : null}
      {view.tone === "warning" ? <Users className="size-[var(--cv-icon)] text-[var(--cv-warning)]" aria-hidden /> : null}
      <span
        data-testid="codevalanche-session-save-label"
        className={
          view.tone === "danger"
            ? "font-medium text-[var(--cv-danger)]"
            : view.tone === "warning"
              ? "font-medium text-[var(--cv-warning)]"
              : undefined
        }
      >
        {translateCodevalancheStudioMessage(view.label)}
      </span>
      {view.detail.length > 0 ? (
        <span data-testid="codevalanche-session-save-detail">
          {view.detail.map((message) => translateCodevalancheStudioMessage(message)).join(" ")}
        </span>
      ) : null}
      {view.showsRetry ? (
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          onClick={props.onRetry}
          data-testid="codevalanche-session-save-retry"
        >
          {studioT("studio.core.tryAgain")}
        </Button>
      ) : null}
      {props.status.state === "conflict" ? (
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          onClick={props.onTakeOver}
          data-testid="codevalanche-session-save-take-over"
        >
          {studioT("studio.session.takeOver")}
        </Button>
      ) : null}
    </div>
  )
}
