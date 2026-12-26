"use client"

// The single sanctioned import point for Radix context-menu (WO-007).
// Call sites style via shared PLATFORM_OVERLAY_* classes; Content/SubContent
// add presence motion and Item shares the dropdown destructive marker. The governance pin forbids direct
// @radix-ui/react-context-menu imports elsewhere.
//
// ONE EXCEPTION: `Root` is non-modal by default (Q31, QA night 25 Sep 2026),
// for the reason `dropdown-menu.tsx` gives — a modal menu swallows the click
// that closes it. The explicit export below takes precedence over the star
// re-export for that one name; `ContextMenu` is Radix's alias for `Root`.
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu"
import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"
import { useSurfaceMotionRef } from "@/hooks/use-surface-motion-ref"
import { closingMenuPointerProps } from "@/lib/ui/closing-menu-pointer"
import { useOverlayWheelRef } from "@/hooks/use-overlay-wheel-ref"
import { useCodevalancheTextDirection } from "@/lib/localization/codevalancheLocalizationRuntime"
import { PLATFORM_OVERLAY_DESTRUCTIVE_ITEM_CLASS, PLATFORM_OVERLAY_MOTION_CLASS } from "@/lib/ui/overlay-styles"

export * from "@radix-ui/react-context-menu"

export function Root(props: ComponentProps<typeof ContextMenuPrimitive.Root>) {
  const direction = useCodevalancheTextDirection()
  return <ContextMenuPrimitive.Root modal={false} {...props} dir={props.dir || direction} />
}

export const ContextMenu = Root

export function Content({ className, ref, ...props }: ComponentProps<typeof ContextMenuPrimitive.Content>) {
  // Non-modal like the dropdown, and portaled by its callers: same wheel rule (useOverlayWheelRef).
  const motionRef = useOverlayWheelRef(useSurfaceMotionRef<HTMLDivElement>(ref))
  return <ContextMenuPrimitive.Content className={cn(PLATFORM_OVERLAY_MOTION_CLASS, className)} {...props} ref={motionRef} />
}

export function SubContent({ className, ref, ...props }: ComponentProps<typeof ContextMenuPrimitive.SubContent>) {
  const motionRef = useOverlayWheelRef(useSurfaceMotionRef<HTMLDivElement>(ref))
  return <ContextMenuPrimitive.SubContent className={cn(PLATFORM_OVERLAY_MOTION_CLASS, className)} {...props} ref={motionRef} />
}

export const ContextMenuContent = Content

// Preserve caller-owned base chrome; share the marker used by dropdowns so
// destructive highlighting receives the same semantic exclusion and tone.
export function Item({ className, variant = 'default', ...props }: ComponentProps<typeof ContextMenuPrimitive.Item> & {
  variant?: 'default' | 'destructive'
}) {
  return <ContextMenuPrimitive.Item data-variant={variant} className={cn(className, variant === 'destructive' && PLATFORM_OVERLAY_DESTRUCTIVE_ITEM_CLASS)} {...props} {...closingMenuPointerProps(props)} />
}

export const ContextMenuItem = Item
