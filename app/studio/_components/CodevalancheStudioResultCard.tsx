import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Pencil, Play } from "@/components/ui/icons"

/** Something an agent made, in the conversation: the picture itself opens it, a small pencil changes it. */
export function CodevalancheStudioResultCard({ picture, title, detail, openLabel, onOpen, changeLabel, onChange, testId }: {
  picture: ReactNode
  title: string
  detail: string
  openLabel: string
  onOpen: () => void
  changeLabel?: string
  onChange?: () => void
  testId: string
}) {
  return <div className="flex w-80 max-w-full items-end overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--cv-fg)]">
    <Button variant="unstyled" size="unstyled" type="button" data-testid={`${testId}-open`} aria-label={`${openLabel} · ${title}`} title={openLabel}
      className="ui-hover-surface flex min-w-0 flex-1 cursor-pointer flex-col text-start" onClick={onOpen}>
      <span className="relative block aspect-[2/1] w-full overflow-hidden">
        {picture}
        <span aria-hidden className="absolute start-1/2 top-1/2 grid size-[var(--cv-control-lg)] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-cv-pill bg-[var(--cv-surface)] text-[var(--cv-fg)] shadow-sm rtl:translate-x-1/2">
          <Play className="size-[var(--cv-icon)]" />
        </span>
      </span>
      <span className="flex min-w-0 flex-col px-3 py-2">
        <b dir="auto" className="truncate font-medium">{title}</b>
        <small className="text-platform-caption text-[var(--cv-fg-muted)]">{detail}</small>
      </span>
    </Button>
    {onChange && changeLabel ? <Button variant="ghost" size="icon-sm" type="button" className="m-2 -ms-[calc(var(--cv-control-md)+var(--cv-space-2))]" data-testid={`${testId}-change`}
      aria-label={`${changeLabel} · ${title}`} title={changeLabel} onClick={onChange}><Pencil aria-hidden /></Button> : null}
  </div>
}
