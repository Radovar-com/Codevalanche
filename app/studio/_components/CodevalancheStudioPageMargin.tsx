// Comments in the page's margin, like Claude Docs (Pages wave 2): each open thread sits beside the place it
// is about, the place is tinted while the thread is pointed at, and a thread the agent took shows that the
// agent is working until its answer (a reply or a new version) arrives. The chosen thread opens in place.
"use client"
import { useContext, useMemo, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { PageThread } from "@/lib/desktop/codevalanchePageThreads"
import { PageAgentTurnContext, type PageAgentTurn } from "./CodevalancheStudioPageAgentTurn"
import type { PageMark } from "./CodevalancheStudioPagePins"

const GAP = 8
const CARD = 64

/** True while a sent thread waits for the agent: no reply after the person's words, no newer page version. */
export function pageThreadAwaitsAgent(thread: PageThread, version: number, turn: PageAgentTurn | null) {
  if (!thread.sent || thread.status !== "open") return false
  if (thread.comments.at(-1)?.author !== "person" || version > thread.anchor.version) return false
  return !!turn?.activeId && thread.sent.conversationId === turn.conversationId && thread.sent.turnId === turn.activeId
}

export function CodevalancheStudioPageMargin({ threads, marks, frameTop, version, selected, choose, children, canvas }: {
  threads: PageThread[]; marks: PageMark[]; frameTop: number; version: number
  /** The page's canvas, where the place a thread is about is tinted. */
  canvas: HTMLElement | null
  selected: string | null; choose: (id: string | null) => void
  /** The chosen thread, in full, shown inside its card. */
  children: ReactNode
}) {
  const turn = useContext(PageAgentTurnContext)
  const [hover, setHover] = useState<string | null>(null)
  const cards = useMemo(() => {
    const at = new Map(marks.map(mark => [mark.id, mark.rect]))
    let floor = 0
    return threads.flatMap((thread, index) => {
      const rect = at.get(thread.id)
      if ((thread.status !== "open" && thread.id !== selected) || !rect) return []
      return [{ thread, index: index + 1, rect, want: frameTop + Math.max(0, rect.y) }]
    }).sort((a, b) => a.want - b.want).map(card => {
      // Cards never overlap: each starts below the one above it, as near its place as it can.
      const top = Math.max(card.want, floor)
      floor = top + (card.thread.id === selected ? 240 : CARD) + GAP
      return { ...card, top }
    })
  }, [threads, marks, frameTop, selected])
  const pointed = cards.find(card => card.thread.id === (hover ?? selected))
  return <>
    {pointed && canvas && createPortal(<span aria-hidden data-testid="page-margin-highlight"
      className="pointer-events-none absolute z-1 rounded-sm bg-[color-mix(in_srgb,var(--ui-brand-accent)_18%,transparent)]"
      style={{ left: pointed.rect.x - 2, top: frameTop + pointed.rect.y - 1, width: pointed.rect.width + 4, height: pointed.rect.height + 2 }} />, canvas)}
    <div data-testid="page-margin" aria-label={t("studio.artifacts.comments")} className="absolute inset-y-0 end-0 w-64 overflow-hidden">
      {cards.map(({ thread, index, top }) => {
        const open = thread.id === selected
        const working = pageThreadAwaitsAgent(thread, version, turn)
        return <div key={thread.id} data-testid="page-margin-card" data-thread-id={thread.id} style={{ top }}
          onPointerEnter={() => setHover(thread.id)} onPointerLeave={() => setHover(null)}
          className={`absolute inset-x-2 rounded-[var(--ui-radius-lg)] bg-[var(--ui-bg-surface)] text-platform-caption shadow-sm ring-1 motion-safe:transition-[top] ${open ? "z-3 ring-[var(--ui-brand-accent)]" : "z-2 ring-[var(--ui-border-subtle)]"}`}>
          {open ? <div className="max-h-[60vh] overflow-auto">{children}</div> :
            <Button variant="unstyled" size="unstyled" onClick={() => choose(thread.id)} onFocus={() => setHover(thread.id)} onBlur={() => setHover(null)}
              className="flex w-full flex-col items-start gap-1 rounded-[inherit] p-2.5 text-start">
              <span className="flex w-full items-center gap-1.5">
                <span className="font-semibold tabular-nums text-[var(--ui-brand-accent)]">#{index}</span>
                <span className="line-clamp-2 min-w-0 flex-1 text-[var(--ui-text-primary)]">{thread.comments[0]?.text}</span>
              </span>
              {working && <span role="status" data-testid="page-margin-working" className="flex items-center gap-1.5 text-[var(--ui-text-muted)]">
                <span aria-hidden className="inline-block size-1.5 animate-pulse rounded-full bg-[var(--ui-brand-accent)]" />{t("studio.artifacts.agentWorking")}
              </span>}
            </Button>}
        </div>
      })}
    </div>
  </>
}
