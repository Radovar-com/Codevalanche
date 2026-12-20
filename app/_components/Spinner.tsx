import { LoaderCircle } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

/**
 * Canonical loading spinner for the Codevalanche V2 active platform shell.
 *
 * Use everywhere the previous codebase rendered `<LoaderCircle className="h-4
 * w-4 animate-spin" />` inline — i.e. button busy states, panel loading
 * indicators, etc. Wraps Lucide `LoaderCircle` plus the spin animation,
 * exposes a small/default/large size, and forwards `aria-label` so a screen
 * reader announces the loading state when the spinner is the sole content.
 */
const SIZE_CLASS = {
  sm: "size-[var(--cv-icon)]",
  md: "size-[var(--cv-icon)]",
  lg: "size-[var(--cv-icon-lg)]",
} as const

export type SpinnerSize = keyof typeof SIZE_CLASS

interface SpinnerProps {
  size?: SpinnerSize
  className?: string
  "aria-label"?: string
  "aria-hidden"?: boolean
}

export function Spinner({
  size = "md",
  className,
  "aria-label": ariaLabel,
  "aria-hidden": ariaHidden,
}: SpinnerProps) {
  return (
    <LoaderCircle
      className={cn(SIZE_CLASS[size], "animate-spin", className)}
      role={ariaLabel ? "status" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaHidden ?? (ariaLabel ? undefined : true)}
    />
  )
}
