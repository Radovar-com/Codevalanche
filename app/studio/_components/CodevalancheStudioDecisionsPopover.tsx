"use client"

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { ListChecks, X } from "@/components/ui/icons"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { StatusPill } from "@/components/ui/status"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { formatCodevalancheStudioNumber, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

const DecisionsHeader = createContext<{ anchor: HTMLDivElement | null; register: (anchor: HTMLDivElement | null) => void } | null>(null)

export function CodevalancheStudioDecisionsHeaderProvider({ children }: { children: ReactNode }) {
  const [anchor, register] = useState<HTMLDivElement | null>(null)
  const header = useMemo(() => ({ anchor, register }), [anchor])
  return <DecisionsHeader.Provider value={header}>{children}</DecisionsHeader.Provider>
}

export function CodevalancheStudioDecisionsHeaderSlot({ workspaceId }: { workspaceId: string }) {
  const header = useContext(DecisionsHeader)
  return header ? <div key={workspaceId} ref={header.register} data-workspace-id={workspaceId} className="ms-auto flex shrink-0 empty:hidden" /> : null
}

export function useCodevalancheStudioDecisionsHeader(workspaceId: string) {
  const anchor = useContext(DecisionsHeader)?.anchor
  return anchor?.dataset.workspaceId === workspaceId ? anchor : null
}

export function CodevalancheStudioDecisionsPopover({ anchor, count, open, onOpenChange, children }: {
  anchor: HTMLDivElement; count: number; open: boolean; onOpenChange(open: boolean): void; children: ReactNode
}) {
  const { t } = useCodevalancheStudioLocalization()
  // "Te așteaptă" (Maintainer, 21 Nov 2026): one list, no tabs.
  const title = t("studio.decisions.waiting")
  const trigger = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open])

  function setOpen(next: boolean) {
    if (!next && heading.current?.closest('[role="dialog"]')?.contains(document.activeElement)) trigger.current?.focus()
    onOpenChange(next)
  }

  return createPortal(<AnchoredPopover label={title} open={open} onOpenChange={setOpen} openOnHover={false}
    side="bottom" align="end" testId="coordinator-decisions-panel"
    className="flex w-[min(22.5rem,calc(100vw-1.5rem))] max-h-[min(25rem,max(15rem,48dvh),var(--radix-popper-available-height))] flex-col overflow-hidden p-0"
    content={<>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--cv-border-subtle)] px-3 py-2">
        <h2 ref={heading} tabIndex={-1} className={"text-platform-body font-semibold " + PLATFORM_FOCUS_RING_INSET_CLASS}>{title}</h2>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.core.close")} onClick={() => setOpen(false)}><X aria-hidden className="size-4" /></Button>
      </header>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-3 [scrollbar-gutter:stable]" data-testid="coordinator-decisions-scroll">{children}</div>
    </>}>
    <Button ref={trigger} type="button" variant="ghost" size="sm" data-testid="coordinator-decisions-toggle"
      aria-label={count ? `${title} · ${t("studio.projectTabs.waiting", { count })}` : title} title={title}
      aria-pressed={open} className="gap-1.5 px-2 aria-pressed:bg-[var(--cv-surface-hover)]">
      <ListChecks aria-hidden className="size-4" />
      {count ? <StatusPill tone="warning" aria-hidden data-testid="coordinator-decisions-count">{formatCodevalancheStudioNumber(count)}</StatusPill> : null}
    </Button>
  </AnchoredPopover>, anchor)
}
