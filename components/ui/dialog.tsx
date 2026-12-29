'use client'

import * as React from 'react'
import { createPortal } from 'react-dom'
import { useComposedRefs } from '@radix-ui/react-compose-refs'
import { RemoveScroll } from 'react-remove-scroll'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { translateCodevalancheStudio as studioT } from '@/lib/localization/codevalancheStudioLocalization'
import { X as XIcon } from '@/components/ui/icons'

import { readDialogTabStops } from './dialog-focus'

import { cn } from '@/lib/utils'
import {useSurfaceMotionRef} from '@/hooks/use-surface-motion-ref'
import { Button } from '@/components/ui/button'
import { PLATFORM_DIALOG_ANCHORED_CONTENT_CLASS, PLATFORM_DIALOG_CONTENT_CLASS, PLATFORM_DIALOG_OVERLAY_CLASS } from '@/lib/ui/dialog-styles'

/**
 * Escape handlers of the mounted shared surfaces. Radix ranks a newly opened
 * layer only after a later render, so for that moment the surface around it
 * still receives Escape first; it hands the key to the innermost open surface.
 * A tooltip hands it over too: it is only a label, so one Escape closes the
 * dialog under it.
 */
const surfaceEscapes = new Map<HTMLElement, React.RefObject<(event: KeyboardEvent) => void>>()

function innermostOpenSurface(target: EventTarget | null) {
  if (!(target instanceof Node)) return null
  let innermost: HTMLElement | null = null
  for (const surface of surfaceEscapes.keys()) {
    if (surface.getAttribute('data-state') === 'open' && surface.contains(target) && (!innermost || innermost.contains(surface))) innermost = surface
  }
  return innermost
}

/** Gives an Escape pressed inside an open dialog to that dialog. */
function escapeInnermostSurface(event: KeyboardEvent) {
  const innermost = innermostOpenSurface(event.target)
  if (innermost) surfaceEscapes.get(innermost)?.current(event)
}

/** Lists a surface, for as long as it is mounted, with what Escape does in it. */
function useSurfaceEscape(onEscape: (event: KeyboardEvent) => void) {
  const escape = React.useRef<(event: KeyboardEvent) => void>(() => {})
  React.useLayoutEffect(() => { escape.current = onEscape })
  const registered = React.useRef<HTMLElement | null>(null)
  return React.useCallback((element: HTMLDivElement | null) => {
    if (registered.current) surfaceEscapes.delete(registered.current)
    registered.current = element
    if (element) surfaceEscapes.set(element, escape)
  }, [])
}

const DialogOpenContext = React.createContext<{ open: boolean; close: () => void }>({ open: false, close: () => {} })

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const [uncontrolledOpen,setUncontrolledOpen]=React.useState(props.defaultOpen??false)
  const open=props.open??uncontrolledOpen
  const change=(next: boolean)=>{setUncontrolledOpen(next);props.onOpenChange?.(next)}
  return <DialogOpenContext.Provider value={{open,close:()=>change(false)}}>
    <DialogPrimitive.Root data-slot="dialog" {...props} open={open} onOpenChange={change} />
  </DialogOpenContext.Provider>
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  const motionRef=useSurfaceMotionRef(ref)
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        PLATFORM_DIALOG_OVERLAY_CLASS,
        className,
      )}
      {...props}
      ref={motionRef}
    />
  )
}

function DialogContent({
  className,
  children,
  ref,
  closeLabel,
  showCloseButton = true,
  overlayClassName,
  lightDismiss = false,
  presentation = 'modal',
  triggerRef,
  onKeyDown,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  closeLabel?: string
  showCloseButton?: boolean
  overlayClassName?: string
  /**
   * For a light-dismiss surface such as the Search palette, rendered inside a
   * `<Dialog modal={false}>` (Q31, QA night 25 Sep 2026). The page stays
   * dimmed, but the dim does not catch the pointer: a click on something
   * behind it closes the dialog AND reaches that thing, instead of closing the
   * dialog and being thrown away. A dialog that asks a question keeps the
   * default, blocking overlay.
   */
  lightDismiss?: boolean
  /** For an anchored `<Dialog modal={false}>`: no backdrop or centered geometry. */
  presentation?: 'modal' | 'anchored'
  /** Logical tab-order anchor when the surface is portalled away from its trigger. */
  triggerRef?: React.RefObject<HTMLElement | null>
}) {
  const {open,close}=React.useContext(DialogOpenContext)
  const register=useSurfaceEscape(event=>{
    props.onEscapeKeyDown?.(event)
    if(event.defaultPrevented)return
    event.preventDefault()
    close()
  })
  const motionRef=useSurfaceMotionRef(useComposedRefs(ref,register))
  const backdropRef=useSurfaceMotionRef<HTMLDivElement>()
  const openerRef = React.useRef<HTMLElement | null>(null)
  // An anchored (nonmodal) surface that closed because focus left it through
  // the page's tab order keeps focus where it went, instead of being pulled
  // back to its opener (1.1.0 anchored Tab exit, kept with Astra 40's return).
  const callerCloseAutoFocus = props.onCloseAutoFocus
  if (presentation === 'anchored') props.onCloseAutoFocus = event => {
    callerCloseAutoFocus?.(event)
    const active = document.activeElement
    if (!event.defaultPrevented && active instanceof HTMLElement && active !== document.body && active.isConnected) event.preventDefault()
  }
  return (
    <DialogPortal data-slot="dialog-portal">
      {presentation === 'anchored' ? null : lightDismiss ? (
        <div
          aria-hidden
          data-slot="dialog-backdrop"
          data-state={open ? "open" : "closed"}
          ref={backdropRef}
          className="pointer-events-none fixed inset-0 z-50 bg-black/50"
        />
      ) : (
        <DialogOverlay className={overlayClassName} />
      )}
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          presentation === 'anchored' ? PLATFORM_DIALOG_ANCHORED_CONTENT_CLASS : PLATFORM_DIALOG_CONTENT_CLASS,
          className,
        )}
        {...props}
        onInteractOutside={event => {
          props.onInteractOutside?.(event)
          // Notifications are shared actions above this modal, not backdrop
          // clicks. Running Undo must preserve the dialog being edited.
          if (event.target instanceof Element && event.target.closest('[data-sonner-toaster]')) event.preventDefault()
        }}
        onOpenAutoFocus={event => {
          openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          props.onOpenAutoFocus?.(event)
        }}
        onCloseAutoFocus={event => {
          props.onCloseAutoFocus?.(event)
          if (!event.defaultPrevented && openerRef.current?.isConnected) {
            event.preventDefault()
            openerRef.current.focus({ preventScroll: true })
          }
        }}
        onKeyDown={event=>{
          onKeyDown?.(event)
          if(presentation!=='anchored'||event.defaultPrevented||event.key!=='Tab'||event.altKey||event.ctrlKey||event.metaKey)return
          // Radix loops even its nonmodal FocusScope. Let an anchored surface's
          // boundary continue through the page's tab order instead.
          const content=event.currentTarget
          const stops=Array.from(content.ownerDocument.querySelectorAll<HTMLElement>('button,a[href],input,select,textarea,[contenteditable]:not([contenteditable="false"]),[tabindex]'))
            .filter(node=>node.tabIndex>=0&&!node.matches(':disabled')&&node.getClientRects().length>0
              &&!node.closest('[inert],[aria-hidden="true"],[data-radix-focus-guard]')
              &&!['hidden','collapse'].includes(getComputedStyle(node).visibility))
            .sort((left,right)=>(left.tabIndex>0?left.tabIndex:Infinity)-(right.tabIndex>0?right.tabIndex:Infinity))
          const inside=stops.filter(node=>content.contains(node))
          const active=content.ownerDocument.activeElement
          if(inside.length>0&&active!== (event.shiftKey?inside[0]:inside.at(-1))&&active!==content)return
          if(active===content&&inside.length>0&&!event.shiftKey)return
          const outside=stops.filter(node=>!content.contains(node))
          const anchor=triggerRef?.current?.isConnected?triggerRef.current:content
          const anchorIndex=outside.indexOf(anchor)
          const before=outside.filter(node=>Boolean(node.compareDocumentPosition(anchor)&Node.DOCUMENT_POSITION_FOLLOWING))
          const after=outside.filter(node=>Boolean(anchor.compareDocumentPosition(node)&Node.DOCUMENT_POSITION_FOLLOWING))
          const target=anchorIndex>=0
            ? outside[anchorIndex+(event.shiftKey?-1:1)]??(event.shiftKey?outside.at(-1):outside[0])
            : event.shiftKey?(before.at(-1)??outside.at(-1)):(after[0]??outside[0])
          event.preventDefault()
          target?.focus()
        }}
        ref={motionRef}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close asChild>
            <Button variant="ghost" size="icon-sm" data-slot="dialog-close" aria-label={closeLabel ?? studioT('studio.core.close')} className="absolute top-2 end-2">
              <XIcon />
              <span className="sr-only">{closeLabel ?? studioT('studio.core.close')}</span>
            </Button>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

/** A layout-only fullscreen layer; also used by page roots and decorative scrims. */
function FullscreenLayer({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('fixed inset-0', className)} {...props} />
}

/** Existing chrome can opt into the shared modal lifecycle without extra DOM or styles. */
function DialogSurface({
  open = true,
  onClose,
  modal = true,
  dismissible = true,
  children,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: Omit<React.ComponentProps<typeof DialogPrimitive.Content>, 'asChild'> & {
  open?: boolean
  onClose: () => void
  modal?: boolean
  dismissible?: boolean
}) {
  const label = props["aria-label"] ?? (React.isValidElement<{ "aria-label"?: string }>(children) ? children.props["aria-label"] : undefined)
  const opener = React.useRef<HTMLElement | null>(null)
  const node = React.useRef<HTMLDivElement | null>(null)
  const register = useSurfaceEscape(event => {
    props.onEscapeKeyDown?.(event)
    if (!dismissible) event.preventDefault()
    if (event.defaultPrevented) return
    event.preventDefault()
    onClose()
  })
  const motionRef = useSurfaceMotionRef(useComposedRefs(node, register))
  // One open autofocus per open: a kept content's focus scope still listens for
  // the mount event, so the reopen below must not add a second handler.
  const autoFocused = React.useRef(false)
  const openAutoFocus = (event: Event) => {
    if (autoFocused.current) return
    autoFocused.current = true
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // Focus still inside a kept content is not what opened it; keep the real opener.
    if (!active || !node.current?.contains(active)) opener.current = active
    onOpenAutoFocus?.(event)
    if (event.defaultPrevented || !node.current) return
    event.preventDefault()
    ;(readDialogTabStops(node.current)[0] ?? node.current).focus({ preventScroll: true })
  }
  // Reopened before its exit animation ends, Radix keeps the closing content:
  // its layer has already seen the press that reopened it (Radix defers an
  // outside press until the click), and its focus scope does not autofocus a
  // second time. Only a press that began after the open may dismiss, and the
  // kept content receives the same open autofocus as a fresh one.
  const openedAt = React.useRef(0)
  const closingNode = React.useRef<HTMLDivElement | null>(null)
  // Closing with focus inside hands it to the opener at once: the hidden or
  // removed stop would otherwise leave it on the page until Radix's deferred
  // close autofocus, and a quick key or read in between finds nothing focused.
  const returnFocus = React.useCallback(() => {
    const active = document.activeElement
    if (active instanceof Node && node.current?.contains(active) && opener.current?.isConnected) {
      opener.current.focus({ preventScroll: true })
    }
  }, [])
  React.useLayoutEffect(() => returnFocus, [returnFocus])
  React.useLayoutEffect(() => {
    if (!open) { returnFocus(); closingNode.current = node.current; autoFocused.current = false; return }
    openedAt.current = performance.now()
    const kept = node.current !== null && node.current === closingNode.current ? node.current : null
    closingNode.current = null
    if (!kept) return
    // The kept focus scope's own listener runs openAutoFocus; only a scope that
    // no longer listens leaves it to this effect.
    const event = new CustomEvent('focusScope.autoFocusOnMount', { bubbles: false, cancelable: true })
    kept.dispatchEvent(event)
    if (!autoFocused.current) openAutoFocus(event)
    if (!event.defaultPrevented && !kept.contains(document.activeElement)) kept.focus({ preventScroll: true })
  }, [open])
  return <Dialog open={open} modal={modal} onOpenChange={next => { if (!next && dismissible) onClose() }}>
    <DialogPrimitive.Title className="sr-only">{label}</DialogPrimitive.Title>
    <RemoveScroll enabled={modal && open} as="div" style={{ display: 'contents' }} allowPinchZoom>
    <DialogPrimitive.Content data-slot="dialog-content" {...props} asChild ref={motionRef}
      aria-modal={modal}
      aria-describedby={undefined}
      onOpenAutoFocus={openAutoFocus}
      onCloseAutoFocus={event => {
        onCloseAutoFocus?.(event)
        if (event.defaultPrevented) return
        event.preventDefault()
        const active = document.activeElement
        if (!modal && active && active !== document.body && !node.current?.contains(active)) return
        if (opener.current?.isConnected) opener.current.focus({ preventScroll: true })
      }}
      onEscapeKeyDown={event => {
        const innermost = innermostOpenSurface(event.target)
        if (innermost && innermost !== node.current && node.current?.contains(innermost)) {
          surfaceEscapes.get(innermost)?.current(event)
          event.preventDefault()
          return
        }
        props.onEscapeKeyDown?.(event)
        if (!dismissible) event.preventDefault()
      }}
      onInteractOutside={event => {
        props.onInteractOutside?.(event)
        if (event.detail.originalEvent.timeStamp < openedAt.current) event.preventDefault()
        const target = event.detail.originalEvent.target
        if (!modal && opener.current !== document.body && target instanceof Node && opener.current?.contains(target)) event.preventDefault()
        if (!dismissible) event.preventDefault()
      }}
      onKeyDown={event => {
        props.onKeyDown?.(event)
        if (event.defaultPrevented || event.key !== 'Tab' || !node.current) return
        const stops = readDialogTabStops(node.current)
        const index = stops.indexOf(document.activeElement as HTMLElement)
        if (!modal) {
          if ((event.shiftKey && index === 0) || (!event.shiftKey && index === stops.length - 1)) {
            event.preventDefault()
            onClose()
          }
          return
        }
        const next = event.shiftKey ? (index <= 0 ? stops.length - 1 : index - 1) : (index + 1) % stops.length
        event.preventDefault()
        const target = stops[next] ?? node.current
        // FocusScope also inspects this press; let it see the original stop before committing our filtered target.
        queueMicrotask(() => { if (target.isConnected && document.activeElement !== target) target.focus() })
      }}
    >{children}</DialogPrimitive.Content>
    </RemoveScroll>
  </Dialog>
}

/** A confirmation can retain its own chrome while keeping alert semantics and a safe default focus. */
function AlertDialogSurface({ onOpenAutoFocus, onInteractOutside, ...props }: Omit<React.ComponentProps<typeof DialogSurface>, 'role' | 'modal'>) {
  return <DialogSurface {...props} role="alertdialog" modal
    onOpenAutoFocus={event => {
      onOpenAutoFocus?.(event)
      if (event.defaultPrevented || !(event.currentTarget instanceof HTMLElement)) return
      event.preventDefault()
      const root = event.currentTarget
      const buttons = readDialogTabStops(root).filter(element => element.tagName === 'BUTTON')
      ;(buttons.at(-1) ?? root).focus()
    }}
    onInteractOutside={event => { onInteractOutside?.(event); event.preventDefault() }}
  />
}

/**
 * A decision kept in the page flow rather than over it, such as a consent
 * banner: alert semantics, the safe answer (`initialFocus`, a selector) focused
 * whenever `focusKey` changes, and `onEscape` while focus is inside. Nothing
 * behind it is locked; omit `onEscape` while the answer is being sent.
 */
function InlineAlertSurface({ initialFocus, focusKey, onEscape, onKeyDown, ref, ...props }: React.ComponentProps<'div'> & {
  initialFocus: string
  focusKey?: React.Key
  onEscape?: () => void
}) {
  const node = React.useRef<HTMLDivElement | null>(null)
  const composedRef = useComposedRefs(ref, node)
  React.useEffect(() => {
    node.current?.querySelector<HTMLElement>(`${initialFocus}:not(:disabled)`)?.focus({ preventScroll: true })
  }, [initialFocus, focusKey])
  return <div {...props} ref={composedRef} role="alertdialog" onKeyDown={event => {
    onKeyDown?.(event)
    if (event.key !== 'Escape' || event.defaultPrevented || !onEscape) return
    event.preventDefault()
    onEscape()
  }} />
}

type PersistentHostProps = React.ComponentProps<'div'> & {
  host: HTMLDivElement
  handlers: React.RefObject<React.HTMLAttributes<HTMLDivElement>>
}

function PersistentHost({ host, handlers, ref, ...props }: PersistentHostProps) {
  const attach = React.useCallback((node: HTMLDivElement | null) => { if (node) node.appendChild(host) }, [host])
  const composedRef = useComposedRefs(ref, attach)
  React.useLayoutEffect(() => {
    handlers.current = props
    return () => { handlers.current = {} }
  })
  return <div {...props} style={{ ...props.style, display: 'contents' }} ref={composedRef} />
}

/** Keep a live connection/controller mounted when only its presentation is hidden. */
function PersistentDialogSurface({ children, open, ...props }: React.ComponentProps<typeof DialogSurface>) {
  const [host] = React.useState(() => typeof document === 'undefined' ? null : document.createElement('div'))
  const childRef = React.isValidElement<{ ref?: React.Ref<HTMLElement> }>(children) ? children.props.ref : undefined
  const childMotionRef = useSurfaceMotionRef(childRef)
  const content = React.isValidElement(children) ? React.cloneElement(children as React.ReactElement<Record<string, unknown>>, {
    'data-slot': 'dialog-content', 'data-state': open ? 'open' : 'closed', ref: childMotionRef,
  }) : children
  const parking = React.useRef<HTMLDivElement | null>(null)
  const slot = React.useRef<HTMLDivElement | null>(null)
  const handlers = React.useRef<React.HTMLAttributes<HTMLDivElement>>({})
  React.useLayoutEffect(() => {
    if (!host) return
    host.style.display = 'contents'
    if (!open) parking.current?.appendChild(host)
    // Reopened before the exit animation ended: the kept slot does not mount again.
    else if (slot.current && host.parentNode !== slot.current) slot.current.appendChild(host)
  }, [host, open])
  const focusContent = () => {
    if (!host?.isConnected) return
    const target = readDialogTabStops(host)[0] ?? host.firstElementChild?.firstElementChild as HTMLElement | undefined
    if (!target || target.closest('[hidden], [inert]')) return
    if (!target.hasAttribute('tabindex') && target.tabIndex < 0) target.setAttribute('tabindex', '-1')
    target.focus({ preventScroll: true })
  }
  const label = React.isValidElement<{ 'aria-label'?: string }>(children) ? children.props['aria-label'] : undefined
  return <>
    <div hidden ref={parking} />
    <DialogSurface {...props} open={open} onOpenAutoFocus={event => {
      props.onOpenAutoFocus?.(event)
      if (event.defaultPrevented) return
      event.preventDefault()
      queueMicrotask(focusContent)
    }} onKeyDown={event => {
      props.onKeyDown?.(event)
      if (event.key === 'Tab' && props.modal !== false && !event.defaultPrevented && host && readDialogTabStops(host).length === 0) {
        event.preventDefault()
        focusContent()
      }
    }}>
      {host ? <PersistentHost host={host} handlers={handlers} aria-label={label} ref={slot} /> : <div />}
    </DialogSurface>
    {host ? createPortal(<div style={{ display: 'contents' }}
      onPointerDownCapture={event => handlers.current.onPointerDownCapture?.(event)}
      onFocusCapture={event => handlers.current.onFocusCapture?.(event)}
      onBlurCapture={event => handlers.current.onBlurCapture?.(event)}
      onKeyDown={event => handlers.current.onKeyDown?.(event)}
      onWheelCapture={event => handlers.current.onWheelCapture?.(event)}
      onScrollCapture={event => handlers.current.onScrollCapture?.(event)}
      onTouchMoveCapture={event => handlers.current.onTouchMoveCapture?.(event)}
      onTouchStartCapture={event => handlers.current.onTouchStartCapture?.(event)}
    >{content}</div>, host) : null}
  </>
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      // Under a close button (top end corner of the dialog) the header keeps clear of it, so a title never runs
      // under the X at a large text size.
      className={cn('flex flex-col gap-2 text-start [[data-slot=dialog-content]:has(>[data-slot=dialog-close])_&]:me-[var(--cv-control-sm)]', className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        'flex flex-col-reverse gap-2 sm:flex-row sm:justify-end',
        className,
      )}
      {...props}
    />
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-platform-h3 font-semibold', className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-muted-foreground text-sm', className)}
      {...props}
    />
  )
}

export {
  DialogSurface,
  AlertDialogSurface,
  InlineAlertSurface,
  PersistentDialogSurface,
  FullscreenLayer,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
  escapeInnermostSurface,
}
