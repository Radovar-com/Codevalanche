"use client"

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { ChevronLeft, ChevronRight, PanelRightClose } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { studioConversationMediaCopy } from "@/lib/localization/codevalancheStudioConversationMediaCopy"

export type StudioDockedVisual = {
  id: string
  title: string
  render: () => ReactNode
}

type Dock = {
  active: StudioDockedVisual | null
  items: StudioDockedVisual[]
  register: (item: StudioDockedVisual) => () => void
  open: (item: StudioDockedVisual) => void
  close: () => void
}

const StudioVisualDockContext = createContext<Dock | null>(null)

export function StudioVisualDockProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<StudioDockedVisual | null>(null)
  const [items, setItems] = useState<StudioDockedVisual[]>([])
  const returnFocus = useRef<HTMLElement | null>(null)

  const register = useCallback((item: StudioDockedVisual) => {
    setItems(current => [...current, item])
    return () => {
      setItems(current => current.filter(entry => entry !== item))
      setActive(current => current === item ? null : current)
    }
  }, [])
  const open = useCallback((item: StudioDockedVisual) => {
    if (!returnFocus.current?.isConnected && document.activeElement instanceof HTMLElement) {
      returnFocus.current = document.activeElement
    }
    setActive(item)
  }, [])
  const close = useCallback(() => {
    setActive(null)
    returnFocus.current?.focus()
    returnFocus.current = null
  }, [])

  return <StudioVisualDockContext.Provider value={{ active, items, register, open, close }}>
    {children}
  </StudioVisualDockContext.Provider>
}

export function useStudioVisualDock() {
  return useContext(StudioVisualDockContext)
}

export function CodevalancheStudioVisualDockPanel() {
  const { translator, t } = useCodevalancheStudioLocalization()
  const labels = studioConversationMediaCopy(translator.locale)
  const dock = useStudioVisualDock()
  const [width, setWidth] = useState(480)
  const drag = useRef<{ x: number; width: number } | null>(null)
  const closeButton = useRef<HTMLButtonElement | null>(null)
  const item = dock?.active
  const close = dock?.close
  const activeIndex = dock?.items.findIndex(entry => entry.id === item?.id) ?? -1

  useEffect(() => {
    if (item) closeButton.current?.focus()
  }, [item])
  useEffect(() => {
    if (!item || !close) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector('[role="dialog"][data-state="open"]')) close?.()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [item, close])

  if (!item || !dock) return null

  function resize(next: number) {
    setWidth(Math.max(320, Math.min(800, next)))
  }

  return (
    <aside
      data-testid="studio-visual-dock-panel"
      aria-label={item.title}
      style={{ width }}
      className="relative flex max-h-full max-w-full shrink-0 flex-col border-s border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]"
    >
      <div
        role="separator"
        aria-label={labels.resize}
        aria-orientation="vertical"
        aria-valuemin={320}
        aria-valuemax={800}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={event => {
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { x: event.clientX, width }
        }}
        onPointerMove={event => {
          if (!drag.current) return
          const direction = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1
          resize(drag.current.width + direction * (drag.current.x - event.clientX))
        }}
        onLostPointerCapture={() => { drag.current = null }}
        onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
          event.preventDefault()
          const direction = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1
          resize(width + direction * (event.key === "ArrowLeft" ? 24 : -24))
        }}
        className="absolute inset-y-0 start-0 z-[var(--cv-layer-sticky)] w-2 cursor-col-resize focus-visible:bg-[var(--cv-surface-hover)]"
      />
      <header className="flex min-h-[var(--cv-control-lg)] items-center gap-2 border-b border-[var(--cv-border-subtle)] px-3">
        <p className="me-auto min-w-0 truncate text-platform-caption font-semibold">{item.title}</p>
        {activeIndex >= 0 && dock.items.length > 1 && (
          <div className="flex items-center gap-1">
            <Button type="button" variant="ghost" size="icon-xs" aria-label={labels.previous} onClick={() => dock.open(dock.items[(activeIndex - 1 + dock.items.length) % dock.items.length]!)}>
              <ChevronLeft aria-hidden className="rtl:-scale-x-100" />
            </Button>
            <span className="text-platform-caption tabular-nums">{activeIndex + 1}/{dock.items.length}</span>
            <Button type="button" variant="ghost" size="icon-xs" aria-label={labels.next} onClick={() => dock.open(dock.items[(activeIndex + 1) % dock.items.length]!)}>
              <ChevronRight aria-hidden className="rtl:-scale-x-100" />
            </Button>
          </div>
        )}
        <Button ref={closeButton} type="button" variant="ghost" size="icon-xs" data-testid="studio-visual-dock-close" aria-label={t("studio.core.close")} onClick={dock.close}>
          <PanelRightClose aria-hidden />
        </Button>
      </header>
      <div key={item.id} className="min-h-0 flex-1 overflow-auto p-3">{item.render()}</div>
    </aside>
  )
}
