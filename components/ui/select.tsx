'use client'

import * as React from 'react'
import * as SelectPrimitive from '@radix-ui/react-select'
import { Check as CheckIcon, ChevronDown as ChevronDownIcon, ChevronUp as ChevronUpIcon } from '@/components/ui/icons'

import { cn } from '@/lib/utils'
import { useSurfaceMotionRef } from '@/hooks/use-surface-motion-ref'
import { useCodevalancheTextDirection } from '@/lib/localization/codevalancheLocalizationRuntime'
import { useCodevalancheStyleNonce } from '@/lib/ui/codevalancheStyleNonce'
import {
  PLATFORM_OVERLAY_CHECK_ITEM_CLASS,
  PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS,
  PLATFORM_OVERLAY_LABEL_CLASS,
  PLATFORM_OVERLAY_MOTION_CLASS,
  PLATFORM_OVERLAY_SCROLL_CONTENT_CLASS,
  PLATFORM_OVERLAY_SEPARATOR_CLASS,
  PLATFORM_SELECT_CAPTION_TRIGGER_CLASS,
  PLATFORM_SELECT_NATURAL_CAPTION_TRIGGER_CLASS,
  PLATFORM_SELECT_SMALL_TRIGGER_CLASS,
  type PlatformSelectTriggerPresentation,
} from '@/lib/ui/overlay-styles'

const SelectMotionContext = React.createContext<{ open: boolean; finishExit: () => void } | null>(null)

function Select({ open: controlledOpen, defaultOpen = false, onOpenChange, ...props }: React.ComponentProps<typeof SelectPrimitive.Root>) {
  const localizedDirection = useCodevalancheTextDirection()
  const direction = props.dir || localizedDirection
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const open = controlledOpen ?? uncontrolledOpen
  const [present, setPresent] = React.useState(open)
  React.useLayoutEffect(() => { if (open) setPresent(true) }, [open])
  const finishExit = React.useCallback(() => { if (!open) setPresent(false) }, [open])
  // Select's Radix content switches to a document fragment immediately on close;
  // unlike Menu/Dialog it has no Presence boundary. Keep its root open during
  // the shared nonvisual exit signal so the same node can reverse on reopening.
  return <SelectMotionContext.Provider value={{ open, finishExit }}>
    <SelectPrimitive.Root data-slot="select" {...props} dir={direction} open={open || present} onOpenChange={next => {
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    }} />
  </SelectMotionContext.Provider>
}

function SelectGroup({
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Group>) {
  return <SelectPrimitive.Group data-slot="select-group" {...props} />
}

function SelectValue({
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />
}

/** The closed selector. Also worn by a menu that opens a searchable list in its place. */
export const SELECT_TRIGGER_CLASS =
  "ui-hover-card group/select-trigger flex w-fit items-center justify-between gap-2 whitespace-nowrap rounded-cv-control border border-[var(--cv-border)] bg-[var(--cv-surface)] px-3 py-1 text-sm text-[var(--cv-fg)] shadow-none outline-none focus-visible:border-[var(--codevalanche-teal)] focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/35 disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-[var(--ui-text-placeholder)] data-[size=default]:h-[var(--cv-control-md)] data-[size=sm]:h-[var(--cv-control-md)] *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-[var(--cv-icon)] [&_svg:not([class*='text-'])]:text-[var(--cv-fg-muted)]"

function SelectTrigger({
  className,
  size = 'default',
  presentation = 'default',
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & {
  size?: 'sm' | 'default'
  /**
   * Typography only: caption scales its font and keeps a 16 px line;
   * caption-natural scales its font with a 1.5 line; small stays at 12/16 px.
   */
  presentation?: PlatformSelectTriggerPresentation
}) {
  const motion = React.useContext(SelectMotionContext)
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      data-presentation={presentation}
      className={cn(
        SELECT_TRIGGER_CLASS,
        presentation === 'caption' ? PLATFORM_SELECT_CAPTION_TRIGGER_CLASS : null,
        presentation === 'caption-natural' ? PLATFORM_SELECT_NATURAL_CAPTION_TRIGGER_CLASS : null,
        presentation === 'small' ? PLATFORM_SELECT_SMALL_TRIGGER_CLASS : null,
        className,
      )}
      {...props}
      data-state={motion?.open ? 'open' : 'closed'}
      aria-expanded={motion?.open}
    >
      {children}
      {/* The chevron turns over while the list is open. Radix puts
          `data-state` on the trigger, so the arrow reads it from its parent —
          without this it pointed down at a list that was already down, which
          is the one thing the arrow exists to tell you. */}
      <SelectPrimitive.Icon asChild>
        <ChevronDownIcon className="cv-chevron size-[var(--cv-icon)] opacity-50" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
}

/**
 * Roughly seven rows and a bit of the eighth.
 *
 * A list capped at the available viewport height grows to whatever fits, which
 * for the eighteen interface languages is a column tall enough to look like a
 * page rather than a menu. Cutting it PART WAY THROUGH a row is the point: a
 * clean edge at the bottom looks like the end of the list, and nobody scrolls
 * a list they believe they can already see all of.
 *
 * Rows are `py-2` around a 20px line, so 36px each; 7.5 of those plus the
 * viewport's own padding is 280px.
 */
const SELECT_CONTENT_MAX_HEIGHT = '17.5rem'

function SelectContent({
  className,
  ref,
  children,
  position = 'popper',
  sideOffset = 6,
  style,
  onAnimationEnd,
  container,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content> & {
  /** Where the list mounts. A native modal <dialog> hides the page behind it, so its lists mount inside. */
  container?: HTMLElement | null
}) {
  const styleNonce = useCodevalancheStyleNonce()
  const motion = React.useContext(SelectMotionContext)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const motionRef = useSurfaceMotionRef<HTMLDivElement>(ref)
  const composedRef = React.useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node
    return motionRef(node)
  }, [motionRef])
  React.useLayoutEffect(() => {
    // Missing styles must not leave a modal Select locked. Reduced motion still
    // supplies cv-presence-close with zero duration, which emits animationend.
    if (!motion?.open && contentRef.current && getComputedStyle(contentRef.current).animationName !== 'cv-presence-close') motion?.finishExit()
  }, [motion?.open, motion?.finishExit])
  return (
    <SelectPrimitive.Portal container={container}>
      <SelectPrimitive.Content
        data-slot="select-content"
        className={cn(
          PLATFORM_OVERLAY_SCROLL_CONTENT_CLASS,
          PLATFORM_OVERLAY_MOTION_CLASS,
          'relative min-w-[var(--cv-size-menu-minimum)] origin-(--radix-select-content-transform-origin)',
          // Softer and a touch slower than the shared overlay motion: a select
          // opens directly under the thing you clicked, so a hard 95% zoom at
          // default speed reads as a flinch rather than as a panel arriving.
          'duration-150 ease-out data-[state=open]:zoom-in-98 data-[state=closed]:zoom-out-98',
          className,
        )}
        position={position}
        sideOffset={sideOffset}
        // Inline, not a utility class. The shared overlay constant carries its
        // own `max-h`, aimed at a dropdown-menu variable this component never
        // sets, and two competing `max-h` utilities are settled by stylesheet
        // order rather than by intent. An inline value cannot lose that race.
        style={{
          maxHeight: `min(${SELECT_CONTENT_MAX_HEIGHT}, var(--radix-select-content-available-height, ${SELECT_CONTENT_MAX_HEIGHT}))`,
          ...style,
        }}
        {...props}
        data-state={motion?.open ? 'open' : 'closed'}
        onAnimationEnd={event => {
          onAnimationEnd?.(event)
          if (event.target === event.currentTarget && event.animationName === 'cv-presence-close') motion?.finishExit()
        }}
        ref={composedRef}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          nonce={styleNonce}
          className={cn(
            'p-1',
            // No `h-[--radix-select-trigger-height]` here. That is the shadcn
            // default and it pins the SCROLLING AREA to the height of the
            // trigger — about one row — so every list opened as a cramped
            // sliver with its own scrollbar no matter how much room was free.
            position === 'popper' && 'w-full min-w-[var(--radix-select-trigger-width)] scroll-my-1',
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  )
}

function SelectLabel({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      data-slot="select-label"
      className={cn(PLATFORM_OVERLAY_LABEL_CLASS, className)}
      {...props}
    />
  )
}

function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        PLATFORM_OVERLAY_CHECK_ITEM_CLASS,
        "w-full ps-3 pe-8 text-start *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className,
      )}
      {...props}
    >
      <span aria-hidden className={PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS}>
        <SelectPrimitive.ItemIndicator>
          <CheckIcon className="size-[var(--cv-icon)]" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  )
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn(PLATFORM_OVERLAY_SEPARATOR_CLASS, 'pointer-events-none -mx-1', className)}
      {...props}
    />
  )
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn(
        'flex cursor-default items-center justify-center py-1',
        className,
      )}
      {...props}
    >
      <ChevronUpIcon className="size-[var(--cv-icon)]" />
    </SelectPrimitive.ScrollUpButton>
  )
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn(
        'flex cursor-default items-center justify-center py-1',
        className,
      )}
      {...props}
    >
      <ChevronDownIcon className="size-[var(--cv-icon)]" />
    </SelectPrimitive.ScrollDownButton>
  )
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}
