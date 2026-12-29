"use client"

import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { ArrowLeft } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_BOARD_SLOT_ID, useCodevalancheStudioHomeBoards, type CodevalancheStudioHomeBoard } from "./codevalancheStudioHomeBoardsStore.ts"

type StudioBoardParts = {
  testId: string
  title: string
  subtitle?: string
  /** Said in the subtitle's place while something needs the person. */
  notice?: ReactNode
  /** The way back from an inner page: the section, then the pages between. It stands before the title. */
  path?: readonly { label: string; onClick: () => void }[]
  /** Names the inner page on screen. Each one keeps its own place in the scroll. */
  page?: string
  /** The one main button, always at the top. */
  action?: ReactNode
  search?: ReactNode
  /** Scroll sideways, never onto a second row. */
  filters?: ReactNode
  end?: ReactNode
  children: ReactNode
  embedded?: boolean
}

const findSlot = () => document.getElementById(CODEVALANCHE_STUDIO_BOARD_SLOT_ID)
/** Where each page was left, while the window lives. */
const places = new Map<string, number>()

/** One home page of the app. Every part has one place, the same on every page; the page only says what goes there. */
export function BoardFrame(input: StudioBoardParts) {
  const { embedded } = input
  // The slot stands before any page opens, so a page is drawn whole the first time.
  const [slot, setSlot] = useState(() => embedded || typeof document === "undefined" ? null : findSlot())
  useLayoutEffect(() => { if (!embedded) setSlot(findSlot()) }, [embedded])
  if (embedded) return <Board {...input} />
  return slot ? createPortal(<Board {...input} />, slot) : null
}

function Board({ testId, title, subtitle, notice, path, page = "", action, search, filters, end, children, embedded }: StudioBoardParts) {
  const spot = `${testId}\u0000${page}`
  const content = useRef<HTMLDivElement>(null)
  const wanted = useRef({ spot: "", top: 0 })
  // What a page lists can arrive after it opens: go back as soon as the place exists, unless the person scrolls first.
  useLayoutEffect(() => {
    const box = content.current
    if (embedded || !box) return
    if (wanted.current.spot !== spot) wanted.current = { spot, top: places.get(spot) ?? 0 }
    else if (!wanted.current.top) return
    box.scrollTop = wanted.current.top
    if (box.scrollTop >= wanted.current.top - 1) wanted.current.top = 0
  })
  const release = () => { wanted.current.top = 0 }
  const parts = search || filters || end
  const head = subtitle || notice || path?.length
  return <section className={embedded ? "cv-board cv-board--embedded" : "cv-board"} data-testid={testId} aria-label={title} onKeyDown={(event) => event.stopPropagation()}>
    {head || parts ? <div className="cv-board-top" data-tools={parts ? "" : undefined}>
      {head ? <header className="cv-board-head">
        <div>
          <div className="cv-board-path" data-deep={path && path.length > 1 ? "" : undefined}>
            {path?.map((step, index) => <Button key={index} variant="unstyled" size="unstyled" type="button" className="cv-board-crumb"
              data-testid={index === path.length - 1 ? "board-back" : "board-back-home"} onClick={step.onClick}><ArrowLeft aria-hidden="true" className="rtl:rotate-180" />{step.label}</Button>)}
            <h2>{title}</h2>
          </div>
          {notice ?? (subtitle ? <p title={subtitle}>{subtitle}</p> : null)}
        </div>
        {action ? <div className="cv-board-act">{action}</div> : null}
      </header> : null}
      {parts ? <div className="cv-board-tools">
        {search}
        <div className="cv-board-filters">{filters}</div>
        {end ? <div className="cv-board-end">{end}</div> : null}
      </div> : null}
    </div> : null}
    <div className="cv-board-content" ref={content} onWheel={release} onTouchMove={release} onPointerDown={release} onKeyDown={release}
      onScroll={embedded ? undefined : (event) => { if (!wanted.current.top) places.set(spot, event.currentTarget.scrollTop) }}>
      <div className="cv-board-body" key={page}>{children}</div>
    </div>
  </section>
}

const WAITING: Partial<Record<CodevalancheStudioHomeBoard, readonly [CodevalancheStudioLocaleKey | null, CodevalancheStudioLocaleKey | null]>> = {
  projects: ["studio.boards.projects", "studio.boards.projectsSubtitle"],
  conversations: ["studio.boards.conversations", "studio.boards.conversationsSubtitle"],
  pages: ["studio.artifacts.pages", "studio.boards.pagesSubtitle"],
  arcade: [null, null],
  automations: ["studio.remaining.automations", "studio.boards.automationsSubtitle"],
}

/**
 * The place the shell keeps for the home pages. While the code of a page is
 * still on its way, the same frame already stands here with its title; the
 * page then covers it, part over part (studio-home-boards.css hides this one).
 */
export function CodevalancheStudioBoardSlot({ open }: { open: boolean }) {
  const { t } = useCodevalancheStudioLocalization()
  const { board } = useCodevalancheStudioHomeBoards()
  const keys = open && board ? WAITING[board] : undefined
  const title = keys?.[0] ? t(keys[0]) : ARCADE_NAME
  return <div id={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} className="contents">
    {keys ? <section className="cv-board" data-waiting="" aria-label={title} aria-busy="true">
      <div className="cv-board-top" data-tools="">
        <header className="cv-board-head"><div><h2>{title}</h2>{keys[1] ? <p>{t(keys[1])}</p> : null}</div></header>
        <div className="cv-board-tools"><Skeleton className="cv-board-wait-search" /></div>
      </div>
      <div className="cv-board-content"><div className={board === "pages" ? "cv-board-pages" : "cv-board-tiles"}>
        {Array.from({ length: 8 }, (_, index) => <Skeleton key={index} className="cv-board-wait-card" />)}
      </div></div>
    </section> : null}
  </div>
}
