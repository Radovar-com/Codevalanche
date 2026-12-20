"use client"
import { ArrowUpRight } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheStudioModelIdAsName } from "./codevalancheStudioResolvedModelSelection.ts"
import { artifactAgentLabel } from "./codevalancheStudioArtifactTargets.ts"
import type { StudioBoard } from "./studioBoard.ts"
import { FrameImage } from "./CodevalancheStudioPageThumbnail.tsx"

function BoardThumbnail({ frames, workspaceId }: Pick<StudioBoard, "frames"> & { workspaceId: string }) {
  if (!frames.length) return null
  const x = Math.min(...frames.map(frame => frame.x))
  const y = Math.min(...frames.map(frame => frame.y))
  const width = Math.max(...frames.map(frame => frame.x + frame.width)) - x
  const height = Math.max(...frames.map(frame => frame.y + frame.height)) - y
  const scale = Math.min(300 / width, 92 / height)
  return <svg viewBox="0 0 320 112" aria-hidden="true" focusable="false"
    className="block size-full rounded-[var(--ui-radius-md)] bg-[var(--ui-bg-page)] text-[var(--ui-brand-accent)]">
    {frames.map((frame, index) => {
      const w = frame.width * scale, h = frame.height * scale
      const left = (320 - width * scale) / 2 + (frame.x - x) * scale
      const top = (112 - height * scale) / 2 + (frame.y - y) * scale
      const name = frame.name.trim()
      const label = name && name.length * 6 < w - 6 ? name : String(index + 1)
      return <g key={frame.pageId} transform={`translate(${left} ${top})`}>
        <title>{frame.name}</title>
        <rect data-board-frame={frame.pageId} width={w} height={h} rx={Math.min(4, w / 8, h / 8)}
          fill="var(--ui-bg-surface)" stroke="currentColor" strokeOpacity=".46" />
        <FrameImage key={JSON.stringify([workspaceId, frame.pageId, frame.version, frame.width, frame.height])}
          workspaceId={workspaceId} {...frame} label={label} w={w} h={h} />
      </g>
    })}
  </svg>
}

export function CodevalancheStudioPublishedBoardCard({ board, workspaceId, onOpen }: { board: StudioBoard; workspaceId: string; onOpen: () => void }) {
  const author = board.createdBy?.agent === "person" ? t("studio.artifacts.you") : artifactAgentLabel(board.createdBy?.agent)
  const label = author && /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/iu.test(author) ? formatCodevalancheStudioModelIdAsName(author) : author
  const metadata = [t("studio.artifacts.board"), label, t("studio.core.aboutVersion", { version: board.version })].filter(Boolean).join(" · ")
  return <section data-testid="published-board-card" aria-label={board.title}
    className="my-2 min-w-0 overflow-hidden rounded-[var(--ui-radius-xl)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-[var(--ui-text-primary)]">
    <Button type="button" variant="unstyled" size="unstyled" onClick={onOpen} aria-label={t("studio.remaining.open") + " · " + board.title}
      className="ui-hover-surface flex w-full min-w-0 flex-col gap-2 rounded-[inherit] p-2.5 text-start">
      {!!board.frames.length && <span className="block h-40 w-full"><BoardThumbnail workspaceId={workspaceId} frames={board.frames} /></span>}
      <span className="flex w-full min-w-0 items-center gap-2 px-1">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-platform-body font-semibold">{board.title}</span>
          <span className="block truncate text-platform-caption text-[var(--ui-text-muted)]">{metadata}</span>
        </span>
        <span className="inline-flex items-center gap-1 text-platform-caption">{t("studio.remaining.open")}<ArrowUpRight aria-hidden className="size-3.5" /></span>
      </span>
    </Button>
  </section>
}
