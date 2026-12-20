"use client"

import { EmptyState } from "@/components/ui/screen-states"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { Card } from "@/components/ui/card"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import {
  countLabel,
  formatCodevalancheStudioByteDelta,
  summarizeCodevalancheStudioReplacementPlan,
} from "@/app/studio/_components/codevalancheStudioSearchReplaceModel"
import type { CodevalancheStudioSearchReplaceController } from "@/app/studio/_components/containers/useCodevalancheStudioSearchReplaceController"

export type CodevalancheStudioSearchReplacePreviewProps = {
  controller: CodevalancheStudioSearchReplaceController
}

export function CodevalancheStudioSearchReplacePreview(
  input: CodevalancheStudioSearchReplacePreviewProps,
) {
  const { controller } = input
  const { state } = controller
  const plan = state.plan
  if (!plan) return null

  const foundMatchCount = state.report?.matchCount ?? plan.matchCount
  const deselectedCount = Math.max(0, foundMatchCount - controller.selectedMatchCount)
  const isApplying = state.status === "applying"

  return (
    <div
      data-testid="search-replace-preview-panel"
      className="flex min-h-0 flex-1 flex-col bg-[var(--cv-surface)]"
    >
      <div className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--cv-border-subtle)] px-4 py-2">
        <div className="min-w-0">
          <p className="truncate text-platform-caption font-semibold text-[var(--cv-fg)]">
            {studioT("studio.remaining.replaceLdquo")}{plan.query}{studioT("studio.remaining.rdquoWithLdquo")}{plan.replacement}{studioT("studio.remaining.rdquo")}
          </p>
          <p
            data-testid="search-replace-preview-summary"
            className="mt-1 text-xs text-[var(--cv-fg-muted)]"
          >
            {summarizeCodevalancheStudioReplacementPlan(plan)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="unstyled"
            data-testid="search-replace-preview-close"
            disabled={isApplying}
            onClick={() => controller.dispatch({ type: "closePreview" })}
            className={`inline-flex h-8 items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 text-xs font-medium text-[var(--codevalanche-neutral-700)] ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
          >
            {studioT("studio.remaining.backToEditor")}
          </Button>
          <Button
            type="button"
            variant="unstyled"
            data-testid="search-replace-apply"
            disabled={isApplying || plan.files.length === 0 || plan.refusals.length > 0}
            onClick={() => void controller.onApplyReplacement()}
            className="inline-flex h-8 items-center gap-2 rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-xs font-semibold text-[var(--codevalanche-neutral-50)] transition-opacity disabled:cursor-not-allowed disabled:opacity-40 dark:bg-[var(--codevalanche-neutral-100)] dark:text-[var(--codevalanche-neutral-900)]"
          >
            {isApplying ? <Spinner size="sm" /> : null}
            {isApplying ? studioT("studio.search.applying") : studioT("studio.remaining.applyReplacement")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-x-6 gap-y-1 border-b border-[var(--cv-border-subtle)] px-4 py-2 text-xs text-[var(--codevalanche-neutral-600)]">
        <span data-testid="search-replace-preview-selection">
          {countLabel(controller.selectedMatchCount, "match", "matches")} {studioT("studio.remaining.selected2")}
          {" "}{deselectedCount} {studioT("studio.remaining.leftOut")}
        </span>
        <span data-testid="search-replace-preview-byte-impact">
          {studioT("studio.remaining.resultingByteImpact")} {formatCodevalancheStudioByteDelta(plan.totalByteDelta)}
        </span>
      </div>

      {plan.refusals.length > 0 ? (
        <Banner
          tone="warning"
          data-testid="search-replace-preview-refusals"
          className="mx-4 mt-3"
        >
          <p className="text-xs font-medium text-[var(--cv-warning)]">
            {countLabel(plan.refusals.length, "file")} {studioT("studio.remaining.cannotBeReplacedNothingIsAppliedWhileARefusalIsListed")}
          </p>
          <ul className="mt-1 space-y-1">
            {plan.refusals.map((refusal) => (
              <li
                key={`${refusal.path}:${refusal.code}`}
                data-testid="search-replace-preview-refusal"
                data-path={refusal.path}
                data-code={refusal.code}
                className="font-mono text-xs text-[var(--ui-code-muted)]"
              >
                {refusal.path} {studioT("studio.remaining.copy4")} {studioT(`studio.search.refusal.${refusal.code}` as const)}
              </li>
            ))}
          </ul>
        </Banner>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
        {plan.files.length === 0 ? (
          <EmptyState message={studioT("studio.remaining.noFileInThisSelectionCanBeReplaced")} actionLabel={studioT("studio.core.close")} onAction={() => controller.dispatch({ type: "closePreview" })} />
        ) : null}
        {plan.files.map((file) => (
          <Card asChild padding="none" key={file.path} className="mb-4"><section
            key={file.path}
            data-testid="search-replace-preview-file"
            data-path={file.path}
          >
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cv-border-subtle)] px-3 py-2">
              <span className="min-w-0 truncate font-mono text-xs font-medium text-[var(--codevalanche-neutral-800)]">
                {file.path}
              </span>
              <span className="shrink-0 text-xs text-[var(--cv-fg-muted)]">
                {countLabel(file.matchCount, "match", "matches")} ·{" "}
                {formatCodevalancheStudioByteDelta(file.byteDelta)}
              </span>
            </header>
            <div className="divide-y divide-[var(--cv-border-subtle)]">
              {file.hunks.map((hunk, index) => (
                <div
                  key={`${file.path}:${hunk.lineNumber}:${index}`}
                  data-testid="search-replace-preview-hunk"
                  className="px-3 py-2"
                >
                  <p className="mb-1 font-mono text-xs text-[var(--cv-fg-muted)]">
                    {studioT("studio.remaining.line")} {hunk.lineNumber}
                  </p>
                  <pre
                    data-testid="search-replace-preview-hunk-before"
                    className="overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-[var(--ui-code-bg)] px-2 py-1 font-mono text-xs text-[var(--ui-code-muted)] line-through"
                  >
                    {hunk.before}
                  </pre>
                  <pre
                    data-testid="search-replace-preview-hunk-after"
                    className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-[var(--ui-code-bg)] px-2 py-1 font-mono text-xs text-[var(--ui-code-fg)]"
                  >
                    {hunk.after}
                  </pre>
                </div>
              ))}
              {file.hunksTruncated ? (
                <p className="px-3 py-2 text-xs text-[var(--cv-fg-muted)]">
                  {studioT("studio.remaining.showingTheFirst")} {file.hunks.length} {studioT("studio.remaining.of")} {file.matchCount} {studioT("studio.remaining.changesInThisFile")}
                </p>
              ) : null}
            </div>
          </section></Card>
        ))}
      </div>
    </div>
  )
}
