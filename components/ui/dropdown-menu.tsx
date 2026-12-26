'use client'

import * as React from 'react'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { Check as CheckIcon, ChevronRight as ChevronRightIcon } from '@/components/ui/icons'

import { DialogSurface } from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'

import { cn } from '@/lib/utils'
import { useSurfaceMotionRef } from '@/hooks/use-surface-motion-ref'
import { closingMenuPointerProps } from '@/lib/ui/closing-menu-pointer'
import { useOverlayWheelRef } from '@/hooks/use-overlay-wheel-ref'
import { useCodevalancheTextDirection } from '@/lib/localization/codevalancheLocalizationRuntime'
import {
  PLATFORM_OVERLAY_CHECK_ITEM_CLASS,
  PLATFORM_OVERLAY_COMPACT_CONTENT_CLASS,
  PLATFORM_OVERLAY_COMPACT_ITEM_CLASS,
  PLATFORM_OVERLAY_COMPACT_LABEL_CLASS,
  PLATFORM_OVERLAY_CONTENT_CLASS,
  PLATFORM_OVERLAY_DESTRUCTIVE_ITEM_CLASS,
  PLATFORM_OVERLAY_ITEM_CLASS,
  PLATFORM_OVERLAY_LABEL_CLASS,
  PLATFORM_OVERLAY_MOTION_CLASS,
  PLATFORM_OVERLAY_SCROLL_CONTENT_CLASS,
  PLATFORM_OVERLAY_SEPARATOR_CLASS,
  PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS,
  PLATFORM_OVERLAY_SHORTCUT_CLASS,
  type PlatformOverlayPresentation,
} from '@/lib/ui/overlay-styles'

const DropdownMenuDismissContext = React.createContext<() => void>(() => {})

const DropdownMenuPresentationContext = React.createContext<PlatformOverlayPresentation>('default')

/**
 * NON-MODAL BY DEFAULT (Q31, QA night 25 Sep 2026): one click is one action.
 *
 * A modal Radix menu sets `pointer-events: none` on <body> while it is open,
 * so the click that closes it lands on nothing: clicking "Automations", or the
 * conversation's "…" button, while any menu was open only closed the menu and
 * the person had to click again. A modal menu also sends focus back to its own
 * trigger after an outside click, taking it from whatever was clicked. A
 * non-modal menu still closes on a click outside, on Escape and on focus
 * leaving it — and the click also reaches what it was aimed at. A caller that
 * genuinely needs a blocking menu passes `modal` explicitly.
 */
function DropdownMenu({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  const localizedDirection = useCodevalancheTextDirection()
  const direction = props.dir || localizedDirection
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(props.defaultOpen ?? false)
  const changeOpen = (open: boolean) => { setUncontrolledOpen(open); props.onOpenChange?.(open) }
  return <DropdownMenuDismissContext.Provider value={() => changeOpen(false)}>
    <DropdownMenuPrimitive.Root data-slot="dropdown-menu" modal={false} {...props} dir={direction}
      open={props.open ?? uncontrolledOpen} onOpenChange={changeOpen} />
  </DropdownMenuDismissContext.Provider>
}

/** Retain bespoke menu geometry while sharing focus, Escape and outside dismissal. */
function MenuSurface(props: Omit<React.ComponentProps<typeof DialogSurface>, 'modal'>) {
  return <DialogSurface {...props} modal={false} onKeyDown={event => {
    props.onKeyDown?.(event)
    if (event.key === 'Tab' && !event.defaultPrevented) {
      event.preventDefault()
      props.onClose()
    }
  }} />
}

function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  return (
    <DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
  )
}

function DropdownMenuTrigger({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  return (
    <DropdownMenuPrimitive.Trigger
      data-slot="dropdown-menu-trigger"
      {...props}
    />
  )
}

/**
 * Places a dropdown's content at a point (a right-click) while Radix keeps it
 * anchored to its trigger: offsets from the trigger's box, mirrored in RTL,
 * where floating-ui's "start" is the right edge and the cross offset flips.
 */
function dropdownMenuPlacementAtPoint(trigger: HTMLElement | null, point: { x: number; y: number } | null | undefined) {
  if (!trigger || !point) return null
  const box = trigger.getBoundingClientRect()
  const rtl = getComputedStyle(trigger).direction === 'rtl'
  return { side: 'bottom' as const, align: 'start' as const, sticky: 'always' as const, sideOffset: point.y - box.bottom,
    alignOffset: rtl ? box.right - point.x : point.x - box.left }
}

function DropdownMenuContent({
  className,
  ref,
  sideOffset = 4,
  presentation = 'default',
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content> & {
  presentation?: PlatformOverlayPresentation
}) {
  // Non-modal and portaled to <body>: inside a modal dialog its wheel would be
  // cancelled by the dialog's scroll lock (see useOverlayWheelRef).
  const motionRef = useOverlayWheelRef(useSurfaceMotionRef<HTMLDivElement>(ref))
  const dismiss = React.useContext(DropdownMenuDismissContext)
  return (
    <DropdownMenuPresentationContext.Provider value={presentation}>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          data-slot="dropdown-menu-content"
          data-presentation={presentation}
          sideOffset={sideOffset}
          className={cn(
            PLATFORM_OVERLAY_SCROLL_CONTENT_CLASS,
            PLATFORM_OVERLAY_MOTION_CLASS,
            'min-w-[var(--cv-size-menu-minimum)] origin-(--radix-dropdown-menu-content-transform-origin) p-1',
            presentation === 'compact' ? PLATFORM_OVERLAY_COMPACT_CONTENT_CLASS : null,
            className,
          )}
          {...props}
          onKeyDown={event => {
            props.onKeyDown?.(event)
            if (event.key === 'Tab' && !event.defaultPrevented) { event.preventDefault(); dismiss() }
          }}
          ref={motionRef}
        />
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPresentationContext.Provider>
  )
}

function DropdownMenuGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return (
    <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  const presentation = React.useContext(DropdownMenuPresentationContext)
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        PLATFORM_OVERLAY_ITEM_CLASS,
        presentation === 'compact' ? PLATFORM_OVERLAY_COMPACT_ITEM_CLASS : null,
        variant === 'destructive' && PLATFORM_OVERLAY_DESTRUCTIVE_ITEM_CLASS,
        'text-start data-[inset]:ps-8',
        className,
      )}
      {...props}
      {...closingMenuPointerProps(props)}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  const presentation = React.useContext(DropdownMenuPresentationContext)
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      className={cn(
        PLATFORM_OVERLAY_CHECK_ITEM_CLASS,
        presentation === 'compact' ? [PLATFORM_OVERLAY_COMPACT_ITEM_CLASS, 'ps-2 pe-8'] : null,
        className,
      )}
      checked={checked}
      {...props}
      {...closingMenuPointerProps(props)}
    >
      <span aria-hidden className={PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS}>
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon className="size-[var(--cv-icon)]" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return (
    <DropdownMenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  indicator = 'default',
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem> & {
  /**
   * Default reserves space for a check at the inline end. Rich domain rows opt into
   * custom placement, then render DropdownMenuItemIndicator in their own slot.
   * This changes presentation only; Radix owns checked state and selection.
   */
  indicator?: 'default' | 'custom'
}) {
  const presentation = React.useContext(DropdownMenuPresentationContext)
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(
        indicator === 'custom' ? PLATFORM_OVERLAY_ITEM_CLASS : PLATFORM_OVERLAY_CHECK_ITEM_CLASS,
        presentation === 'compact' ? [PLATFORM_OVERLAY_COMPACT_ITEM_CLASS, indicator === 'default' && 'ps-2 pe-8'] : null,
        className,
      )}
      {...props}
      {...closingMenuPointerProps(props)}
    >
      {indicator === 'custom' ? null : <span aria-hidden className={PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS}>
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon className="size-[var(--cv-icon)]" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>}
      {children}
    </DropdownMenuPrimitive.RadioItem>
  )
}

function DropdownMenuItemIndicator({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.ItemIndicator>) {
  return <DropdownMenuPrimitive.ItemIndicator data-slot="dropdown-menu-item-indicator" {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & {
  inset?: boolean
}) {
  const presentation = React.useContext(DropdownMenuPresentationContext)
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        PLATFORM_OVERLAY_LABEL_CLASS,
        presentation === 'compact' ? PLATFORM_OVERLAY_COMPACT_LABEL_CLASS : null,
        'data-[inset]:ps-8',
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn(PLATFORM_OVERLAY_SEPARATOR_CLASS, '-mx-1', className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(PLATFORM_OVERLAY_SHORTCUT_CLASS, className)}
      {...props}
    />
  )
}

/**
 * An on/off setting inside a menu: the label, and a switch at the end of the
 * row. The whole row is the control (`menuitemcheckbox`, Space/Enter or a
 * click toggles it), and choosing it keeps the menu open, so the person sees
 * the switch move. The switch is drawn, not a second focus stop.
 */
function DropdownMenuSwitchItem({
  className,
  children,
  description,
  descriptionTestId,
  checked,
  onCheckedChange,
  onSelect,
  ...props
}: Omit<React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>, 'checked' | 'onCheckedChange'> & {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  /** One quieter line under the label saying what the setting does. */
  description?: React.ReactNode
  descriptionTestId?: string
}) {
  const presentation = React.useContext(DropdownMenuPresentationContext)
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-switch-item"
      className={cn(
        PLATFORM_OVERLAY_ITEM_CLASS,
        presentation === 'compact' ? PLATFORM_OVERLAY_COMPACT_ITEM_CLASS : null,
        'gap-3 text-start',
        className,
      )}
      checked={checked}
      onCheckedChange={value => onCheckedChange(value === true)}
      onSelect={event => { onSelect?.(event); event.preventDefault() }}
      {...props}
      {...closingMenuPointerProps(props)}
    >
      {description ? (
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate">{children}</span>
          <span data-testid={descriptionTestId} className="whitespace-normal text-platform-caption text-[var(--cv-fg-muted)]">{description}</span>
        </span>
      ) : <span className="min-w-0 flex-1 truncate">{children}</span>}
      <Switch checked={checked} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

/**
 * A row with a small action at its end ("Listen" beside a voice): the row is
 * one item, the action is the next item in the arrow-key order, and choosing
 * the action keeps the menu open. Pass the row's main item as `children`.
 */
function DropdownMenuActionRow({ className, children, action, ...props }: React.ComponentProps<'div'> & { action?: React.ReactNode }) {
  return (
    <div data-slot="dropdown-menu-action-row" className={cn('flex min-w-0 items-center gap-1 [&>[data-slot=dropdown-menu-item]]:min-w-0 [&>[data-slot=dropdown-menu-item]]:flex-1 [&>[data-slot=dropdown-menu-radio-item]]:min-w-0 [&>[data-slot=dropdown-menu-radio-item]]:flex-1', className)} {...props}>
      {children}
      {action}
    </div>
  )
}

function DropdownMenuItemAction({ className, onSelect, ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Item>) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item-action"
      className={cn(
        'cv-menu-item inline-flex h-[var(--cv-control-sm)] shrink-0 select-none items-center gap-1 rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-medium text-[var(--cv-fg-secondary)] outline-none',
        'ui-hover-surface data-[disabled]:pointer-events-none',
        '[&_svg]:pointer-events-none [&_svg]:size-[var(--cv-icon)] [&_svg]:shrink-0',
        className,
      )}
      onSelect={event => { onSelect?.(event); event.preventDefault() }}
      {...props}
      {...closingMenuPointerProps(props)}
    />
  )
}

function DropdownMenuSub({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  const presentation = React.useContext(DropdownMenuPresentationContext)
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        PLATFORM_OVERLAY_ITEM_CLASS,
        presentation === 'compact' ? PLATFORM_OVERLAY_COMPACT_ITEM_CLASS : null,
        'text-start data-[state=open]:bg-[var(--cv-surface-hover)] data-[state=open]:text-[var(--cv-fg)] data-[inset]:ps-8',
        className,
      )}
      {...props}
      {...closingMenuPointerProps(props)}
    >
      {children}
      <ChevronRightIcon className="ms-auto size-[var(--cv-icon)] rtl:rotate-180" />
    </DropdownMenuPrimitive.SubTrigger>
  )
}

function DropdownMenuSubContent({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  const motionRef = useOverlayWheelRef(useSurfaceMotionRef<HTMLDivElement>(ref))
  const presentation = React.useContext(DropdownMenuPresentationContext)
  return (
    <DropdownMenuPrimitive.SubContent
      data-slot="dropdown-menu-sub-content"
      className={cn(
        PLATFORM_OVERLAY_CONTENT_CLASS,
        PLATFORM_OVERLAY_MOTION_CLASS,
        'min-w-[var(--cv-size-menu-minimum)] origin-(--radix-dropdown-menu-content-transform-origin) p-1',
        presentation === 'compact' ? PLATFORM_OVERLAY_COMPACT_CONTENT_CLASS : null,
        className,
      )}
      {...props}
      ref={motionRef}
    />
  )
}

export {
  MenuSurface,
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  dropdownMenuPlacementAtPoint,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuItemIndicator,
  DropdownMenuSwitchItem,
  DropdownMenuActionRow,
  DropdownMenuItemAction,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
