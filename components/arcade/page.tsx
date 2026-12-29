"use client"

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { Icon } from "./Icon"
import s from "./Arcade.module.css"

/** One screen of Arcade, drawn the way the host draws its own pages. */
type ArcadeScreenProps = {
  title: string
  subtitle?: string
  /** The way back from an inner page, from the first screen to the one before this. */
  path?: readonly { label: string; onClick: () => void }[]
  /** Names the inner page: each one keeps its own place in the scroll. */
  page?: string
  action?: ReactNode
  search?: ReactNode
  filters?: ReactNode
  children: ReactNode
}
/** The page Arcade fills. A game kept in the corner outlives it. */
export type ArcadePage = {
  active: boolean
  /** Grows with every press on Arcade in the navigation: each one asks for the first screen. */
  presses: number
  show: () => void
  leave: () => void
  Frame: ComponentType<ArcadeScreenProps>
}

/** A project, or one conversation in it, where an agent can make a game. */
type ArcadePlace = { id: string; project: string; conversation?: string; agent?: { name: string; subscription: boolean } }
/** The conversation a game came from. One that was deleted leaves only the place where a new one can start. */
export type ArcadeOrigin = { title: string; project: string } | { gone: string }
export type ArcadePlaces = {
  /** The first one is what a new game gets. An empty project name is a project still to be made. */
  list: () => readonly ArcadePlace[]
  /** Whether a new conversation would start on a subscription. False too when nobody can tell. */
  newOnSubscription: () => Promise<boolean>
  /** Asked before `open` and `reveal`. When unfinished work says no, its question waits under this page. */
  mayOpen: (id: string) => boolean
  /** Puts the chosen conversation on screen, made when it is new, and answers with its key. */
  open: (id: string, title: string, projectName: string) => Promise<string>
  /** Puts a conversation on screen, or says that it is gone. */
  reveal: (conversation: string | undefined) => boolean
  /** Undefined when nobody can tell. */
  origin: (conversation: string | undefined) => ArcadeOrigin | undefined
}

type ModalText = { close: string; onClose: () => void }
const Modal = createContext<ModalText | null>(null)

/** Without the pages of the new bar, Arcade covers the window the way it always did. */
export function ArcadeWindow({ title, subtitle, path, page, action, search, filters, children }: ArcadeScreenProps) {
  const modal = useContext(Modal)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const surface = box.current?.parentElement
    if (!surface) return
    const peers = Array.from(document.body.children).filter((node): node is HTMLElement =>
      node !== surface && node instanceof HTMLElement && !node.inert && !node.matches("script,link,style,noscript"))
    for (const node of peers) { node.dataset.arcadeInert = "true"; node.inert = true }
    return () => { for (const node of peers) { delete node.dataset.arcadeInert; node.inert = false } }
  }, [])
  useLayoutEffect(() => { if (box.current) box.current.scrollTop = 0 }, [page])
  useEffect(() => {
    const before = document.activeElement
    if (!box.current?.contains(before)) box.current?.focus({ preventScroll: true })
    return () => { if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true }) }
  }, [])
  return createPortal(<section className={s.shell}>
    <div className={s.catalog} ref={box} tabIndex={-1} role="dialog" aria-modal aria-label={title}
      onKeyDown={event => {
        if (event.key !== "Tab" || event.defaultPrevented) return
        const stops = Array.from(box.current?.querySelectorAll<HTMLElement | SVGSVGElement>('button:not(:disabled),[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]') ?? [])
          .filter(node => node.tabIndex >= 0 && !node.closest("[inert],[hidden]") && node.getClientRects().length > 0)
        const now = document.activeElement
        if (stops.some(node => node === now) && now !== (event.shiftKey ? stops[0] : stops.at(-1))) return
        event.preventDefault()
        ;(event.shiftKey ? stops.at(-1) : stops[0])?.focus()
      }}>
      <div className={s.catalogInner}>
        {path && <nav className={s.tools}>{path.map((step, index) => <Button key={index} variant="ghost" size="sm" type="button"
          data-testid={index === path.length - 1 ? "board-back" : "board-back-home"} onClick={step.onClick}><Icon name="back"/><bdi>{step.label}</bdi></Button>)}</nav>}
        <div className={s.topRow}><div><h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>
          <div className={s.topActions}>{action}
            {modal && <Button variant="ghost" size="icon-sm" type="button" aria-label={modal.close} title={modal.close} data-testid="arcade-close" onClick={modal.onClose}><Icon name="x"/></Button>}
          </div></div>
        {(search || filters) && <div className={s.tools}>{search}{filters}</div>}
        {children}
      </div>
    </div>
  </section>, document.body)
}

/** The host's page, or a window of Arcade's own when the host has none. */
export function useArcadePage(host: ArcadePage | undefined, presses: number) {
  const [place, setPlace] = useState<"page" | "away">("page"), active = place === "page"
  useLayoutEffect(() => { setPlace("page") }, [presses])
  return useMemo<ArcadePage>(() => host ?? {
    active, presses, show: () => setPlace("page"), leave: () => setPlace("away"), Frame: ArcadeWindow,
  }, [host, active, presses])
}
export function ArcadeModal({ children, ...text }: ModalText & { children: ReactNode }) {
  return <Modal.Provider value={text}>{children}</Modal.Provider>
}
