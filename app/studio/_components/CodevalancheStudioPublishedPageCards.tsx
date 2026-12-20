// A closed card is metadata only. Opening a preview is the user's choice:
// no document reads or running scripts while scrolling through old replies.
"use client"
import { lazy, Suspense, useState } from "react"
import { AppWindow, ArrowUpRight, ChevronDown } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { artifactAgentLabel } from "./codevalancheStudioArtifactTargets.ts"
import type { PublishedPage } from "./codevalancheStudioPublishedPages.ts"
import { CodevalancheStudioPublishedBoardCard } from "./CodevalancheStudioPublishedBoardCard.tsx"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"
import { PageThumbnail } from "./CodevalancheStudioPageThumbnail.tsx"

const InlinePage = lazy(() => import("./CodevalancheStudioPublishedPage").then(m => ({ default: m.CodevalancheStudioPublishedPage })))

export function PageGlyph() {
  return <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-[var(--ui-radius-md)] bg-[color-mix(in_srgb,var(--ui-brand-accent)_11%,transparent)] text-[var(--ui-brand-accent)]">
    <AppWindow className="size-5" />
  </span>
}

function PageCard({ page, workspaceId, onOpen }: { page: PublishedPage; workspaceId: string; onOpen: () => void }) {
  const [previewPageId, setPreviewPageId] = useState<string | null>(null)
  const expanded = previewPageId === page.pageId
  const author = page.createdBy?.agent === "person" ? t("studio.artifacts.you") : artifactAgentLabel(page.createdBy?.agent)
  const metadata = [author, t("studio.core.aboutVersion", { version: page.latestVersion })].filter(Boolean).join(" · ")
  const supported = page.supported !== false
  const summary = <>
    <PageGlyph />
    <span className="min-w-0 flex-1">
      <span className="block truncate text-platform-body font-semibold">{page.title}</span>
      <span title={page.createdBy?.agent || metadata} className="block truncate text-platform-caption text-[var(--ui-text-muted)]">{metadata}</span>
    </span>
  </>
  return <section data-testid="published-page-card" aria-label={page.title}
    className="my-2 min-w-0 overflow-hidden rounded-[var(--ui-radius-xl)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-[var(--ui-text-primary)]">
    {supported && !expanded && <Button variant="unstyled" size="unstyled" type="button" tabIndex={-1} onClick={onOpen}
      aria-label={t("studio.remaining.open") + " · " + page.title} data-testid="page-thumbnail-open"
      className="ui-hover-surface block h-40 w-full overflow-hidden border-b border-[var(--ui-border-subtle)]">
      <PageThumbnail workspaceId={workspaceId} pageId={page.pageId} version={page.latestVersion} label={page.title} />
    </Button>}
    <div className="flex min-w-0 items-center gap-2 px-2.5 py-2">
      {!supported ? <div className="flex min-w-0 items-center gap-3 p-1">{summary}</div> :
      <Button variant="unstyled" size="unstyled" type="button"
        data-testid="page-inline-toggle" aria-expanded={supported && expanded}
        title={t("studio.artifacts.preview")} aria-label={t("studio.artifacts.preview") + " · " + page.title}
        onClick={() => setPreviewPageId(expanded ? null : page.pageId)}
        className="group flex min-w-0 flex-1 items-center gap-3 rounded-[var(--ui-radius-md)] p-1 text-start">
        {summary}
        <ChevronDown aria-hidden className={`size-4 shrink-0 text-[var(--ui-text-muted)] group-hover:text-[var(--ui-text-primary)] motion-safe:transition-transform ${expanded ? "rotate-180" : ""}`} />
      </Button>}
      {supported && <Button size="sm" variant="ghost" aria-label={t("studio.remaining.open")} title={t("studio.artifacts.openPage")} onClick={onOpen}>
        {t("studio.remaining.open")}<ArrowUpRight aria-hidden className="size-3.5" />
      </Button>}
    </div>
    {!supported ? <p className="px-4 pb-3 text-platform-caption text-[var(--ui-text-muted)]">{t("studio.artifacts.pageNewerApp")}</p> :
      expanded ? <div data-testid="page-inline-preview" className="flex cv-page-preview min-h-48 resize-y flex-col overflow-auto border-t border-[var(--ui-border-subtle)] bg-[var(--ui-bg-page)]">
        <Suspense fallback={<p role="status" className="m-auto text-platform-caption">{t("studio.artifacts.loading")}</p>}>
          <InlinePage workspaceId={workspaceId} page={page} inline />
        </Suspense>
      </div> : null}
  </section>
}

export function CodevalancheStudioPublishedPageCards({ runId, conversationId }: { runId: string; conversationId: string }) {
  const state = useStudioArtifacts()
  if (!state || state.conversationId !== conversationId) return null
  const boards = state.boards?.filter(board => board.createdByRunId === runId && board.createdBy?.conversationId === conversationId) ?? []
  const grouped = new Set(boards.flatMap(board => board.frames.map(frame => frame.pageId)))
  return <>{boards.map(board =>
    <CodevalancheStudioPublishedBoardCard key={board.boardId} workspaceId={state.workspaceId} board={board} onOpen={() => state.openBoardId(board.boardId)} />)}
    {state.pages.filter(page => page.createdByRunId === runId && page.createdBy?.conversationId === conversationId && !grouped.has(page.pageId)).map(page =>
    <PageCard key={JSON.stringify([state.workspaceId, page.pageId])} page={page} workspaceId={state.workspaceId} onOpen={() => state.openPage(page)} />)}</>
}
