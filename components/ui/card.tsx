"use client"

import * as React from "react"
import { Slot } from "@radix-ui/react-slot"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"
import { CARD_INSET_CLASS, CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"

const PADDING = { none: "", sm: "p-3", md: "p-4", lg: "p-6" } as const
type CardPadding = keyof typeof PADDING

const SURFACE = CARD_SURFACE_CLASS

/**
 * The one card. `surface` is a quiet container; `inset` sits inside another
 * surface; `interactive` strengthens its border on hover.
 * For a card that opens something use CardButton, or pass your
 * link with `asChild` and `variant="interactive"`. Padding is the caller's
 * only geometry choice.
 */
type CardProps = React.ComponentProps<"div"> & {
  variant?: "surface" | "interactive" | "inset"
  padding?: CardPadding
  asChild?: boolean
}

function Card({ variant = "surface", padding = "md", asChild = false, className, ...props }: CardProps) {
  const Comp = asChild ? Slot : "div"
  const interactive = variant === "interactive"
  return (
    <Comp
      data-slot="card"
      data-interactive={interactive ? "" : undefined}
      className={cn(
        "cv-card relative min-w-0 text-start",
        variant === "inset" ? CARD_INSET_CLASS : SURFACE,
        interactive && ["ui-hover-card", PLATFORM_FOCUS_RING_CLASS],
        PADDING[padding],
        className,
      )}
      {...props}
    />
  )
}

/** A whole card that is one action (open a project, pick a template). Put
 *  CardTitle and CardDescription inside with `as="span"`. */
function CardButton({ padding = "md", className, type = "button", ...props }: React.ComponentProps<"button"> & { padding?: CardPadding }) {
  return (
    <button
      type={type}
      data-slot="card"
      data-interactive=""
      className={cn("cv-card ui-hover-card relative block min-w-0 text-start outline-none", SURFACE, PLATFORM_FOCUS_RING_CLASS, PADDING[padding], className)}
      {...props}
    />
  )
}

function CardTitle({ as: Tag = "h3", className, ...props }: React.HTMLAttributes<HTMLElement> & { as?: "h2" | "h3" | "h4" | "span" }) {
  return <Tag data-slot="card-title" className={cn("block text-platform-body font-semibold text-[var(--cv-fg)]", className)} {...props} />
}

function CardDescription({ as: Tag = "p", className, ...props }: React.HTMLAttributes<HTMLElement> & { as?: "p" | "span" }) {
  return <Tag data-slot="card-description" className={cn("block text-platform-caption text-[var(--cv-fg-muted)]", className)} {...props} />
}

export { Card, CardButton, CardTitle, CardDescription }
