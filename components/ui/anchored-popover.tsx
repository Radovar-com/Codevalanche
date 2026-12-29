"use client"

import * as React from "react"
import { Popper, PopperAnchor, PopperContent } from "@radix-ui/react-popper"
import { Portal } from "@radix-ui/react-portal"
import { Root as DismissableLayer } from "@radix-ui/react-dismissable-layer"

import { cn } from "@/lib/utils"
import { useSurfaceMotionRef } from "@/hooks/use-surface-motion-ref"
import { PLATFORM_OVERLAY_CONTENT_CLASS } from "@/lib/ui/overlay-styles"

/** How long the pointer may travel between the trigger and the panel before it closes. */
const ANCHORED_POPOVER_CLOSE_DELAY_MS = 180
const ANCHORED_POPOVER_OPEN_DELAY_MS = 300

/**
 * A small panel pinned to the element it explains, above it by default, never
 * a full-screen overlay. It opens on hover (after a short pause) and on click
 * or Enter, stays open while the pointer is over the trigger or the panel,
 * and closes on Escape, an outside click, or the pointer leaving both. A click
 * pins it open until one of those.
 *
 * The trigger is the single child (it receives the handlers and the aria
 * wiring); the panel content comes from `content`. A panel whose choice ends
 * it (a picker) passes `content` as a function and calls `close` after the
 * choice, so its owner needs no open state of its own. Non-modal: focus stays
 * where it is, and the page behind keeps working.
 */
export function AnchoredPopover({
  children,
  content,
  label,
  side = "top",
  align = "start",
  openOnHover = true,
  openOnFocus = false,
  open: openProp,
  onOpenChange,
  className,
  testId,
}: {
  children: React.ReactElement<React.HTMLAttributes<HTMLElement>>
  content: React.ReactNode | ((panel: { close: () => void }) => React.ReactNode)
  /** The panel's accessible name. */
  label: string
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  openOnHover?: boolean
  /** A keyboard preview. Down or Enter moves to the first action, Escape goes back. */
  openOnFocus?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  className?: string
  testId?: string
}) {
  const [ownOpen, setOwnOpen] = React.useState(false)
  const open = openProp ?? ownOpen
  const pinned = React.useRef(false)
  const focusBack = React.useRef(false)
  const anchor = React.useRef<HTMLElement | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const panelId = React.useId()
  // The `cv-surface` motion shows the panel only once it is open and marked ready (as the menus and tooltips do).
  const motionRef = useSurfaceMotionRef<HTMLDivElement>()

  const setOpen = React.useCallback((next: boolean) => {
    if (!next) pinned.current = false
    setOwnOpen(next)
    onOpenChange?.(next)
  }, [onOpenChange])
  const clearTimer = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null } }
  React.useEffect(() => clearTimer, [])

  const hoverIn = () => {
    if (!openOnHover) return
    clearTimer()
    if (!open) timer.current = setTimeout(() => setOpen(true), ANCHORED_POPOVER_OPEN_DELAY_MS)
  }
  const hoverOut = () => {
    if (!openOnHover) return
    clearTimer()
    if (!pinned.current) timer.current = setTimeout(() => setOpen(false), ANCHORED_POPOVER_CLOSE_DELAY_MS)
  }

  const trigger = children.props
  return (
    <Popper>
      <PopperAnchor asChild>
        {React.cloneElement(children, {
          "aria-expanded": open,
          "aria-controls": open ? panelId : undefined,
          "aria-haspopup": "dialog",
          onFocus: (event: React.FocusEvent<HTMLElement>) => {
            trigger.onFocus?.(event)
            if (!openOnFocus) return
            anchor.current = event.currentTarget
            if (!focusBack.current && event.currentTarget.matches(":focus-visible")) { clearTimer(); setOpen(true) }
          },
          onBlur: (event: React.FocusEvent<HTMLElement>) => {
            trigger.onBlur?.(event)
            if (openOnFocus && event.relatedTarget instanceof Node && !document.getElementById(panelId)?.contains(event.relatedTarget)) {
              clearTimer(); setOpen(false)
            }
          },
          onPointerEnter: (event: React.PointerEvent<HTMLElement>) => { trigger.onPointerEnter?.(event); if (event.pointerType !== "touch") hoverIn() },
          onPointerLeave: (event: React.PointerEvent<HTMLElement>) => { trigger.onPointerLeave?.(event); if (event.pointerType !== "touch") hoverOut() },
          onClick: (event: React.MouseEvent<HTMLElement>) => {
            trigger.onClick?.(event)
            if (event.defaultPrevented) return
            clearTimer()
            if (open && pinned.current) { setOpen(false); return }
            pinned.current = true
            setOpen(true)
          },
          onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
            trigger.onKeyDown?.(event)
            if (event.defaultPrevented || event.target !== event.currentTarget) return
            if (openOnFocus && open && (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ")) {
              event.preventDefault()
              clearTimer()
              pinned.current = true
              const panel = document.getElementById(panelId)
              ;(panel?.querySelector<HTMLElement>("button:not(:disabled),a[href]") ?? panel)?.focus()
              return
            }
            if (event.key === "Escape" && open) { event.preventDefault(); setOpen(false); return }
            if (event.key !== "Enter" && event.key !== " ") return
            event.preventDefault()
            pinned.current = !open
            setOpen(!open)
          },
        } as React.HTMLAttributes<HTMLElement>)}
      </PopperAnchor>
      {open ? (
        <Portal>
          <DismissableLayer
            asChild
            onEscapeKeyDown={() => {
              clearTimer()
              setOpen(false)
              if (openOnFocus && document.getElementById(panelId)?.contains(document.activeElement)) {
                focusBack.current = true
                anchor.current?.focus({ preventScroll: true })
                focusBack.current = false
              }
            }}
            onPointerDownOutside={(event) => {
              const target = event.target
              // A press on the trigger itself is the trigger's click, not an outside one.
              if (target instanceof Element && target.closest(`[aria-controls="${panelId}"]`)) { event.preventDefault(); return }
              setOpen(false)
            }}
            onFocusOutside={(event) => {
              event.preventDefault()
              if (openOnFocus && event.target !== anchor.current) setOpen(false)
            }}
          >
            <PopperContent
              ref={motionRef}
              data-state="open"
              id={panelId}
              tabIndex={openOnFocus ? -1 : undefined}
              role="dialog"
              aria-label={label}
              side={side}
              align={align}
              sideOffset={8}
              collisionPadding={12}
              data-testid={testId}
              onPointerEnter={() => { if (openOnHover) clearTimer() }}
              onPointerLeave={(event) => { if (event.pointerType !== "touch") hoverOut() }}
              className={cn(
                PLATFORM_OVERLAY_CONTENT_CLASS,
                "cv-surface z-[var(--z-popover)] w-[var(--ui-popover-width)] max-h-[var(--ui-popover-max-height)] overflow-y-auto",
                className,
              )}
            >
              {typeof content === "function" ? content({ close: () => setOpen(false) }) : content}
            </PopperContent>
          </DismissableLayer>
        </Portal>
      ) : null}
    </Popper>
  )
}

/**
 * Two columns of name and value inside a popover: names dimmed and never
 * wrapping, values wrapping only between words (a long token such as a
 * selector or a URL may wrap anywhere rather than spill out).
 */
export function PropertyList({ rows, className, testId }: {
  rows: readonly { readonly id: string; readonly name: React.ReactNode; readonly value: React.ReactNode; readonly mono?: boolean }[]
  className?: string
  testId?: string
}) {
  return (
    <dl data-testid={testId} className={cn("grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-platform-caption", className)}>
      {rows.map((row) => (
        <React.Fragment key={row.id}>
          <dt className="whitespace-nowrap text-[var(--cv-fg-muted)]">{row.name}</dt>
          <dd
            data-row={row.id}
            className={cn(
              "m-0 min-w-0 whitespace-pre-wrap break-normal [overflow-wrap:break-word] text-[var(--cv-fg)]",
              row.mono ? "font-mono" : null,
            )}
          >{row.value}</dd>
        </React.Fragment>
      ))}
    </dl>
  )
}
