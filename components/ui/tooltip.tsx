"use client"

import * as React from "react"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"

import { cn } from "@/lib/utils"
import { escapeInnermostSurface } from "@/components/ui/dialog"
import { useSurfaceMotionRef } from "@/hooks/use-surface-motion-ref"
import { PLATFORM_TOOLTIP_SURFACE_CLASS } from "@/lib/ui/overlay-styles"

/**
 * Canonical tooltip for the Codevalanche platform shell. Replaces ad-hoc native
 * `title=` attributes with a single styled, token-driven tooltip (dark surface,
 * --z-tooltip layer, motion-token entrance). Use `<SimpleTooltip label={…}>` to
 * wrap any trigger element; reach for the lower-level parts only when you need
 * custom placement/content.
 */

function TooltipProvider({
  delayDuration = 200,
  skipDelayDuration = 300,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  "use memo"
  return (
    <TooltipPrimitive.Provider
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      {...props}
    />
  )
}

const Tooltip = TooltipPrimitive.Root
const TooltipTrigger = TooltipPrimitive.Trigger

function TooltipContent({
  className,
  ref,
  sideOffset = 6,
  variant = 'default',
  children,
  onEscapeKeyDown,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  variant?: 'default' | 'surface'
}) {
  "use memo"
  const motionRef = useSurfaceMotionRef<HTMLDivElement>(ref)
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-variant={variant}
        sideOffset={sideOffset}
        className={cn(
          "z-[var(--z-tooltip)] max-w-[var(--cv-size-tooltip-max-w)] [overflow-wrap:anywhere] rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-2 py-1 text-platform-caption font-medium text-[var(--codevalanche-neutral-50)] shadow-md",
          "cv-surface",
          variant === 'surface' ? PLATFORM_TOOLTIP_SURFACE_CLASS : null,
          className,
        )}
        {...props}
        onEscapeKeyDown={event => {
          onEscapeKeyDown?.(event)
          if (!event.defaultPrevented) escapeInnermostSurface(event)
        }}
        ref={motionRef}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

/**
 * Gap for a control sitting inside a card's padding (the composer's Send slot:
 * 10px from its edge). The default 6px lands the tooltip ON the card's border;
 * this clears the border by 4px (owner, 9 Nov 2026: "the hover sits wrong").
 */
const TOOLTIP_OFFSET_INSIDE_CARD = 14

/**
 * Convenience wrapper: `<SimpleTooltip label="Close">{trigger}</SimpleTooltip>`.
 * Renders the child unchanged when `label` is empty, so it is safe to apply
 * unconditionally in place of a native `title=`.
 *
 * `suppressed`: keep the tooltip closed, e.g. while the menu its trigger opens
 * is open. A tooltip that opens over an open menu covers it and, being the
 * newest layer, takes the first Escape, so the menu would need two.
 *
 * `sideOffset`: gap to the trigger (default 6); `TOOLTIP_OFFSET_INSIDE_CARD`
 * for a control inside a card's padding.
 */
function SimpleTooltip({
  label,
  side,
  align,
  contentClassName,
  variant,
  suppressed = false,
  sideOffset,
  children,
}: {
  label: React.ReactNode
  side?: React.ComponentProps<typeof TooltipPrimitive.Content>["side"]
  align?: React.ComponentProps<typeof TooltipPrimitive.Content>["align"]
  contentClassName?: string
  variant?: 'default' | 'surface'
  suppressed?: boolean
  sideOffset?: number
  children: React.ReactNode
}) {
  "use memo"
  const [open, setOpen] = React.useState(false)
  if (label === null || label === undefined || label === "") return <>{children}</>
  return (
    <Tooltip open={open && !suppressed} onOpenChange={setOpen}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} align={align} sideOffset={sideOffset} variant={variant} className={contentClassName}
        onEscapeKeyDown={() => setOpen(false)}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, SimpleTooltip, TOOLTIP_OFFSET_INSIDE_CARD }
