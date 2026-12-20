"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Search } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Banner } from "@/components/ui/banner"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import {
  countLabel,
  describeCodevalancheStudioSearchExclusions,
  describeCodevalancheStudioSearchFileGroup,
  describeCodevalancheStudioSearchTruncation,
  isCodevalancheStudioSearchReplaceFileSelected,
  isCodevalancheStudioSearchReplaceMatchSelected,
  summarizeCodevalancheStudioSearchReport,
} from "@/app/studio/_components/codevalancheStudioSearchReplaceModel"
import type { CodevalancheStudioSearchReplaceController } from "@/app/studio/_components/containers/useCodevalancheStudioSearchReplaceController"

const FIELD_CLASS = [
  "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 text-xs text-[var(--codevalanche-neutral-700)] outline-none",
  PLATFORM_TRANSITION_COLORS_CLASS,
  "placeholder:text-[var(--ui-text-placeholder)] focus:border-[var(--codevalanche-teal)]",
].join(" ")

export type CodevalancheStudioSearchReplacePanelProps = {
  controller: CodevalancheStudioSearchReplaceController
}

export function CodevalancheStudioSearchReplacePanel(input: CodevalancheStudioSearchReplacePanelProps) {
  const { controller } = input
  const { state, dispatch } = controller
  const report = state.report
  const isBusy = state.status === "searching" || state.status === "planning" ||
    state.status === "applying" || state.status === "undoing"
  const truncation = report ? describeCodevalancheStudioSearchTruncation(report) : null
  const exclusions = report ? describeCodevalancheStudioSearchExclusions(report) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="search-replace-panel">
      <form onSubmit={controller.onSubmitSearch} className="grid gap-2 px-3 pb-3">
        <Input
          value={state.query}
          onChange={(event) => dispatch({ type: "setQuery", value: event.target.value })}
          placeholder={studioT("studio.remaining.searchLiteralText")}
          aria-label={studioT("studio.remaining.searchWorkspaceForLiteralText")}
          data-testid="search-replace-query"
          className={FIELD_CLASS}
        />
        <Input
          value={state.replacement}
          onChange={(event) => dispatch({ type: "setReplacement", value: event.target.value })}
          placeholder={studioT("studio.remaining.replaceWith")}
          aria-label={studioT("studio.remaining.replacementText")}
          data-testid="search-replace-replacement"
          className={FIELD_CLASS}
        />
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-[var(--codevalanche-neutral-600)]">
            <Checkbox
              checked={state.caseSensitive}
              onChange={(event) => dispatch({ type: "setCaseSensitive", value: event.target.checked })}
              data-testid="search-replace-case-sensitive"
            />
            {studioT("studio.remaining.matchCase")}
          </label>
          <label className="flex items-center gap-2 text-xs text-[var(--codevalanche-neutral-600)]">
            <Checkbox
              checked={state.wholeWord}
              onChange={(event) => dispatch({ type: "setWholeWord", value: event.target.checked })}
              data-testid="search-replace-whole-word"
            />
            {studioT("studio.remaining.wholeWord")}
          </label>
        </div>
        <Input
          value={state.includePatterns}
          onChange={(event) => dispatch({ type: "setIncludePatterns", value: event.target.value })}
          placeholder={studioT("studio.remaining.includePathsEGAppTsx")}
          aria-label={studioT("studio.remaining.includePathPatterns")}
          data-testid="search-replace-include"
          className={`${FIELD_CLASS} font-mono`}
        />
        <Input
          value={state.excludePatterns}
          onChange={(event) => dispatch({ type: "setExcludePatterns", value: event.target.value })}
          placeholder={studioT("studio.remaining.excludePaths")}
          aria-label={studioT("studio.remaining.excludePathPatterns")}
          data-testid="search-replace-exclude"
          className={`${FIELD_CLASS} font-mono`}
        />
        {isBusy ? <BusyIndicator size="sm" showLabel label={studioT(state.status === "searching" ? "studio.search.searching" : state.status === "undoing" ? "studio.componentCopy.undoing" : "studio.core.loading")} testId="search-replace-submit" /> : null}
        {!(isBusy) ? <Button
          type="submit"
          variant="unstyled"

          data-testid="search-replace-submit"
          className={`inline-flex h-[var(--cv-control-md)] items-center justify-center gap-2 rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-xs font-medium text-[var(--codevalanche-neutral-50)] hover:bg-[var(--codevalanche-neutral-800)] disabled:cursor-not-allowed disabled:bg-[var(--codevalanche-neutral-200)] disabled:text-[var(--cv-fg-muted)] ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
        >
          {state.status === "searching" ? <BusyIndicator decorative size="sm" /> : <Search className="size-[var(--cv-icon)]" />}
          {state.status === "searching" ? studioT("studio.search.searching") : studioT("studio.remaining.search")}
        </Button> : null}
      </form>

      {state.error ? (
        <Banner tone="warning"
          data-testid="search-replace-error"
          className="mx-3 mb-2"
        >
          {state.error}
        </Banner>
      ) : null}

      {state.notice ? (
        <Banner tone="info"
          data-testid="search-replace-notice"
          className="mx-3 mb-2"
        >
          {state.notice}
        </Banner>
      ) : null}

      {state.applied ? (
        <Card
          data-testid="search-replace-applied"
          padding="sm" className="mx-3 mb-2"
        >
          <p className="text-xs text-[var(--codevalanche-neutral-700)]">
            {countLabel(state.applied.changedPaths.length, "file")} {studioT("studio.remaining.changedByThisReplacement")}
          </p>
          {state.undoDivergedPaths.length > 0 ? (
            <Banner tone="warning" data-testid="search-replace-undo-stale" className="mt-2">
              <p className="text-xs text-[var(--cv-warning)]">
                {studioT("studio.remaining.undoWasRefused")} {state.undoDivergedPaths.join(", ")} {studioT("studio.remaining.changedAfterTheReplacementRestoringWillDiscardThoseLaterChanges")}
              </p>
              {!(isBusy) ? <Button
                type="button"
                variant="unstyled"

                data-testid="search-replace-undo-confirm"
                onClick={() => void controller.onUndoReplacement({ acknowledgeExternalChanges: true })}
                className={`mt-2 inline-flex h-8 items-center rounded-[var(--cv-radius-control)] border border-[var(--ui-code-border)] px-2 text-xs font-medium text-[var(--ui-code-fg)] hover:bg-[var(--ui-code-border)] ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
              >
                {studioT("studio.remaining.restoreAnyway")}
              </Button> : null}
            </Banner>
          ) : (
            (!(isBusy) ? <Button
              type="button"
              variant="unstyled"

              data-testid="search-replace-undo"
              onClick={() => void controller.onUndoReplacement()}
              className={`mt-2 inline-flex h-8 items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 text-xs font-medium text-[var(--codevalanche-neutral-700)] ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
            >
              {state.status === "undoing" ? studioT("studio.componentCopy.undoing") : studioT("studio.remaining.undoReplacement")}
            </Button> : null)
          )}
        </Card>
      ) : null}

      {/* f72: mounted before any result so a screen reader announces the count when the search finishes. */}
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="search-replace-announcer">
        {report ? summarizeCodevalancheStudioSearchReport(report) : ""}
      </div>
      {report ? (
        <div className="border-t border-[var(--cv-border-subtle)] px-3 py-2">
          <p data-testid="search-replace-summary" className="text-xs text-[var(--codevalanche-neutral-600)]">
            {summarizeCodevalancheStudioSearchReport(report)}
          </p>
          {truncation ? (
            <Banner tone="warning" data-testid="search-replace-truncation" className="mt-1">
              {truncation}
            </Banner>
          ) : null}
          {exclusions ? (
            <p data-testid="search-replace-skipped" className="mt-1 text-xs text-[var(--cv-fg-muted)]">
              {exclusions}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
        {report?.files.map((file) => {
          const dirty = controller.dirtyPaths.includes(file.path)
          return (
            <Card variant="inset" padding="none"
              key={file.path}
              data-testid="search-replace-file"
              data-path={file.path}
              className="mb-2"
            >
              <div className="flex items-center gap-2 px-2 py-2">
                {!dirty ? <Checkbox
                  checked={isCodevalancheStudioSearchReplaceFileSelected(state, file.path) && !dirty}
                  onChange={() => dispatch({ type: "toggleFile", path: file.path })}
                  aria-label={studioT("studio.search.includeFile", { path: file.path })}
                  data-testid="search-replace-file-toggle"
                /> : null}
                <span
                  className="min-w-0 flex-1 truncate text-platform-caption font-medium text-[var(--codevalanche-neutral-800)]"
                  title={file.path}
                >
                  {file.path}
                </span>
                <span className="shrink-0 text-xs text-[var(--cv-fg-muted)]">
                  {describeCodevalancheStudioSearchFileGroup(file)}
                </span>
              </div>
              {dirty ? (
                <p
                  data-testid="search-replace-file-dirty"
                  className="px-2 pb-2 text-xs text-[var(--cv-warning)]"
                >
                  {studioT("studio.remaining.excludedThisFileHasUnsavedEditorChanges")}
                </p>
              ) : null}
              {file.matches.map((match) => (
                <div
                  key={match.matchId}
                  data-testid="search-replace-match"
                  data-match-id={match.matchId}
                  className="flex items-start gap-2 px-2 py-1"
                >
                  {!dirty && isCodevalancheStudioSearchReplaceFileSelected(state, file.path) ? <Checkbox
                    checked={isCodevalancheStudioSearchReplaceMatchSelected(state, file.path, match.matchId) && !dirty}
                    onChange={() => dispatch({ type: "toggleMatch", matchId: match.matchId })}
                    aria-label={studioT("studio.search.includeMatch", { line: match.lineNumber, path: file.path })}
                    data-testid="search-replace-match-toggle"
                    className="mt-1"
                  /> : null}
                  <Button
                    type="button"
                    variant="unstyled"
                    size="unstyled"
                    data-testid="search-replace-match-open"
                    onClick={() => void controller.onOpenMatch(file.path, match.lineNumber)}
                    className={`flex min-w-0 flex-1 items-baseline gap-2 whitespace-normal rounded-md px-1 py-0 text-left ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
                  >
                    <span className="shrink-0 font-mono text-xs text-[var(--cv-fg-muted)]">
                      {match.lineNumber}{studioT("studio.remaining.copy3")}{match.columnNumber}
                    </span>
                    <span className="min-w-0 break-all font-mono text-xs text-[var(--codevalanche-neutral-700)]">
                      {match.linePreview.slice(0, match.previewMatchStart)}
                      <mark className="rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-teal)]/25 text-[var(--codevalanche-neutral-900)]">
                        {match.linePreview.slice(match.previewMatchStart, match.previewMatchEnd)}
                      </mark>
                      {match.linePreview.slice(match.previewMatchEnd)}
                    </span>
                  </Button>
                </div>
              ))}
            </Card>
          )
        })}
      </div>

      {report && report.matchCount > 0 ? (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--cv-border-subtle)] px-3 py-2">
          <span data-testid="search-replace-selection-count" className="text-xs text-[var(--codevalanche-neutral-600)]">
            {countLabel(controller.selectedMatchCount, "match", "matches")} {studioT("studio.remaining.selected")}
          </span>
          {!(isBusy || controller.selectedMatchCount === 0) ? <Button
            type="button"
            variant="unstyled"

            data-testid="search-replace-preview"
            onClick={() => void controller.onPreviewReplacement()}
            className={`inline-flex h-8 items-center gap-2 rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-xs font-semibold text-[var(--codevalanche-neutral-50)] disabled:cursor-not-allowed disabled:opacity-40 dark:bg-[var(--codevalanche-neutral-100)] dark:text-[var(--codevalanche-neutral-900)] ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
          >
            {state.status === "planning" ? <BusyIndicator decorative size="sm" /> : null}
            {studioT("studio.remaining.previewReplacement")}
          </Button> : null}
        </div>
      ) : null}
    </div>
  )
}
