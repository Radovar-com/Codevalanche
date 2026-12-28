"use client"

import { Maximize2, Minimize2, Plus, X } from "@/components/ui/icons"
import { useLayoutEffect, useRef, type ComponentProps, type KeyboardEvent, type ReactNode, type RefObject } from "react"

import { Button } from "@/components/ui/button"
import { CHIP_TRACK_GAP_CLASS, chipFaceClassName } from "@/components/ui/chip-styles"
import { SimpleTooltip, TooltipProvider } from "@/components/ui/tooltip"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import type { CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry"

const ICON_BUTTON_CLASS = [
  "grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--ui-radius-sm)] text-[var(--cv-fg-muted)]",
  "transition-colors duration-[var(--motion-base)] ease-[var(--ease-out)]",
  "ui-hover-surface",
].join(" ")

/** A header icon button with its tooltip; panes that draw their own header add theirs (the Changes panel's Refresh). */
export function CodevalancheStudioPaneIconButton(input: {
  label: string
  testId: string
  pressed?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
} & Pick<ComponentProps<typeof Button>, "onFocus" | "onBlur" | "onMouseDown">) {
  return (
    <SimpleTooltip label={input.label} side="bottom">
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        aria-label={input.label}
        aria-pressed={input.pressed}
        disabled={input.disabled}
        data-testid={input.testId}
        onFocus={input.onFocus}
        onBlur={input.onBlur}
        onMouseDown={input.onMouseDown}
        onClick={input.onClick}
        className={ICON_BUTTON_CLASS}
      >
        {input.children}
      </Button>
    </SimpleTooltip>
  )
}

/**
 * Every pane's own controls, at the end of its header: maximize (or restore)
 * and close. Each pane puts these at the end of its header.
 */
export function CodevalancheStudioPaneControls(input: {
  closeDisabled?: boolean
  kind: CodevalancheStudioPaneKind | "mix" | "arcade"
  name: string
  maximized: boolean
  onToggleMaximized: () => void
  onClose: () => void
}) {
  return (
    <TooltipProvider>
      <div data-testid={`codevalanche-pane-controls-${input.kind}`} className="flex shrink-0 items-center gap-1">
        <CodevalancheStudioPaneIconButton
          label={input.maximized ? studioT("studio.panes.restore") : studioT("studio.panes.maximize")}
          testId={`codevalanche-pane-maximize-${input.kind}`}
          pressed={input.maximized}
          onClick={input.onToggleMaximized}
        >
          {input.maximized ? <Minimize2 aria-hidden className="size-[var(--cv-icon)]" /> : <Maximize2 aria-hidden className="size-[var(--cv-icon)]" />}
        </CodevalancheStudioPaneIconButton>
        <CodevalancheStudioPaneIconButton
          label={studioT("studio.panes.closePane", { name: input.name })}
          testId={`codevalanche-pane-close-${input.kind}`}
          onClick={input.onClose}
          disabled={input.closeDisabled}
        >
          <X aria-hidden className="size-[var(--cv-icon)]" />
        </CodevalancheStudioPaneIconButton>
      </div>
    </TooltipProvider>
  )
}

/**
 * A pane's 40px header row: its tabs (or its name) first, its controls last. A focused control that goes away
 * hands the focus to the header's first one; `bodyFocus` says the same of one in the pane's body.
 */
export function CodevalancheStudioPaneHeader(input: { children: ReactNode; controls: ReactNode; testId?: string; bodyFocus?: RefObject<HTMLElement | null>; wrapTabs?: boolean }) {
  const headerRef = useRef<HTMLDivElement>(null)
  const lastFocused = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const body = input.bodyFocus, bodyGone = !!body?.current && !body.current.isConnected
    if (body && bodyGone) body.current = null
    if (!bodyGone && (!lastFocused.current || lastFocused.current.isConnected) || document.activeElement !== document.body) return
    headerRef.current?.querySelector<HTMLElement>('button:not(:disabled), [href], [tabindex="0"]')?.focus()
  })
  return (
    <div ref={headerRef} data-testid={input.testId} onFocusCapture={event => { lastFocused.current = event.target as HTMLElement }} className={(input.wrapTabs ? "h-auto! " : "") + "cv-studio-panel-header flex box-border h-10 min-h-10 min-w-0 shrink-0 items-center gap-1 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2"}>
      <div className="flex min-w-0 flex-1 items-center gap-1">{input.children}</div>
      {input.controls}
    </div>
  )
}

/** Long names often share their start, so a tab cuts the middle and keeps the end that tells them apart. */
function PaneTabLabel({ label }: { label: string }) {
  if (label.length <= 20) return <span className="min-w-0 truncate">{label}</span>
  return <span className="inline-flex min-w-0 max-w-full overflow-hidden align-bottom"><span className="min-w-0 truncate">{label.slice(0, -10)}</span><span className="shrink-0">{label.slice(-10)}</span></span>
}

export function CodevalancheStudioPaneTitle(input: { children: ReactNode }) {
  return <h2 className="truncate px-1 text-platform-label font-medium text-[var(--cv-fg)]">{input.children}</h2>
}

export type CodevalancheStudioPaneTab = {
  readonly id: string
  readonly label: string
  readonly title?: string
  readonly icon?: ReactNode
  readonly count?: number
  /** A small dot after the label (a side chat that answered while hidden, an unsaved file). */
  readonly marked?: boolean
  readonly markTone?: "attention"
  /** What the dot means, for readers that cannot see it. */
  readonly markLabel?: string
  readonly closable?: boolean
}

/**
 * The tabs of one pane, in its header: arrows move between them, each has its
 * own ×, and "+" (when the kind can add one) sits after the last.
 */
export function CodevalancheStudioPaneTabs(input: {
  testId: string
  ariaLabel: string
  tabs: readonly CodevalancheStudioPaneTab[]
  activeId: string | null
  compactWhenNarrow?: boolean
  formatCount?(count: number): string
  onSelect: (id: string) => void
  onClose?: (id: string) => void
  closeLabel?: (tab: CodevalancheStudioPaneTab) => string
  onAdd?: () => void
  addLabel?: string
}) {
  const refs = useRef(new Map<string, HTMLButtonElement>())
  const addRef = useRef<HTMLButtonElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const pendingClose = useRef<{ closedId: string; nextId: string | null } | null>(null)
  const tabStopId = input.tabs.some(tab => tab.id === input.activeId) ? input.activeId : input.tabs[0]?.id
  useLayoutEffect(() => {
    const pending = pendingClose.current
    if (!pending || input.tabs.some(tab => tab.id === pending.closedId)) return
    pendingClose.current = null
    if (document.activeElement !== document.body && document.activeElement?.isConnected) return
    const next = input.tabs.find(tab => tab.id === input.activeId)
      ?? input.tabs.find(tab => tab.id === pending.nextId) ?? input.tabs[0]
    if (next) {
      if (input.activeId !== next.id) input.onSelect(next.id)
      refs.current.get(next.id)?.focus()
    } else {
      (addRef.current ?? containerRef.current)?.focus()
    }
  }, [input.tabs, input.activeId, input.onSelect])
  // The tab in use is never left beyond the strip's edge.
  useLayoutEffect(() => {
    if (input.activeId) refs.current.get(input.activeId)?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }, [input.activeId, input.tabs.length])
  const closeTab = (id: string) => {
    const index = input.tabs.findIndex(tab => tab.id === id)
    const next = input.tabs[index + 1] ?? input.tabs[index - 1]
    pendingClose.current = { closedId: id, nextId: next?.id ?? null }
    input.onClose?.(id)
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const index = input.tabs.findIndex((tab) => tab.id === id)
    if (index === -1 || input.tabs.length === 0) return
    const last = input.tabs.length - 1
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const next = event.key === "Home" ? 0
      : event.key === "End" ? last
        : event.key === (rtl ? "ArrowLeft" : "ArrowRight") ? (index + 1) % input.tabs.length
          : event.key === (rtl ? "ArrowRight" : "ArrowLeft") ? (index - 1 + input.tabs.length) % input.tabs.length
            : null
    if (next === null) return
    event.preventDefault()
    const target = input.tabs[next]
    input.onSelect(target.id)
    refs.current.get(target.id)?.focus()
  }
  return (
    <div ref={containerRef} tabIndex={-1} className={"flex min-w-0 flex-1 items-center gap-1" + (input.compactWhenNarrow ? " @container text-platform-caption" : "")}>
      <div role="tablist" aria-label={input.ariaLabel} data-testid={input.testId} className={[
        "min-w-0 items-center py-1 overflow-x-auto [scrollbar-width:none]", CHIP_TRACK_GAP_CLASS,
        input.compactWhenNarrow ? "grid w-full grid-cols-[auto_auto] px-1 @[26em]:flex @[26em]:flex-wrap" : "flex",
      ].join(" ")}>
        {input.tabs.map((tab) => {
          const active = tab.id === input.activeId
          return (
            <div
              key={tab.id}
              className={[
                chipFaceClassName(active),
                input.compactWhenNarrow ? "min-w-max min-h-[var(--cv-size-repository-tab-min-h)] px-0!" : "min-w-0",
                "max-w-[var(--cv-size-pane-chrome-max-w)] shrink-0",
              ].join(" ")}
            >
              <Button
                variant="unstyled"
                size="unstyled"
                ref={(element) => {
                  if (element) refs.current.set(tab.id, element)
                  else refs.current.delete(tab.id)
                }}
                type="button"
                role="tab"
                data-codevalanche-pane-focus={`tab:${tab.id}`}
                aria-label={[tab.label, tab.marked && tab.markLabel ? tab.markLabel : null, tab.count ? input.formatCount?.(tab.count) ?? String(tab.count) : null].filter(Boolean).join(" ")}
                aria-selected={active}
                tabIndex={tab.id === tabStopId ? 0 : -1}
                title={tab.title ?? tab.label}
                onClick={() => input.onSelect(tab.id)}
                onKeyDown={(event) => handleKeyDown(event, tab.id)}
                className={"flex min-w-0 flex-1 items-center gap-1 self-stretch overflow-hidden text-[length:inherit] leading-[inherit] [font-weight:inherit] " +
                  (input.compactWhenNarrow ? "rounded-[inherit] px-1 text-center @[26em]:px-1.5 @[30em]:px-3" : "text-start")}
              >
                {tab.icon}<span data-pane-tab-label="" className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap"><PaneTabLabel label={tab.label} /></span>
                {tab.marked && tab.markLabel ? <span className="sr-only"> {tab.markLabel}</span> : null}
                {tab.count ? <span className="ms-1 inline-flex min-w-4 items-center justify-center rounded-full bg-[var(--cv-warning)]/15 px-1 text-platform-caption font-semibold tabular-nums text-[var(--cv-warning)]">{input.formatCount?.(tab.count) ?? tab.count}</span> : null}
                {tab.marked ? <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${tab.markTone === "attention" ? "bg-[var(--cv-warning)]" : "bg-[var(--cv-accent)]"}`} /> : null}
              </Button>
              {input.onClose && tab.closable !== false ? (
                <Button
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  data-codevalanche-pane-focus={`close-tab:${tab.id}`}
                  aria-label={input.closeLabel ? input.closeLabel(tab) : studioT("studio.panes.closePane", { name: tab.label })}
                  onClick={() => closeTab(tab.id)}
                  className="cv-text-target grid size-[var(--cv-icon)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface"
                >
                  <X aria-hidden className="size-[var(--cv-icon)]" />
                </Button>
              ) : null}
            </div>
          )
        })}
      </div>
      {input.onAdd ? (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          ref={addRef}
          aria-label={input.addLabel ?? studioT("studio.remaining.newTab")}
          title={input.addLabel ?? studioT("studio.remaining.newTab")}
          data-testid={`${input.testId}-add`}
          onClick={input.onAdd}
          className={ICON_BUTTON_CLASS}
        >
          <Plus aria-hidden className="size-[var(--cv-icon)]" />
        </Button>
      ) : null}
    </div>
  )
}
