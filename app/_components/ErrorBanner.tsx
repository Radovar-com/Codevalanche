import { ErrorNotice } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

/**
 * Canonical error banner for the Codevalanche V2 active platform shell.
 *
 * Replaces every inline rose-tinted error block (rose-50 surface + rose-200
 * border + rose-700 text) that the previous codebase rendered for caught
 * form / network / agent errors.
 * Uses the platform `--codevalanche-red` semantic token (with light/dark overrides in
 * globals.css), so the banner reads correctly in both modes.
 *
 * Two variants: `inline` (the default flat row used inside form panels and
 * agent loops) and `panel` (a softer rounded-[var(--cv-radius-surface)] card used as a top-of-page
 * notice, matching the visual rhythm of WorkspacePanel).
 */
const VARIANT_CLASS = {
  inline: "rounded-[var(--cv-radius-surface)] border border-[var(--codevalanche-red)]/30 bg-[var(--codevalanche-red)]/10 px-3 py-2 text-sm text-[var(--codevalanche-red)]",
  panel:
    "rounded-[var(--cv-radius-surface)] border border-[var(--codevalanche-red)]/30 bg-[var(--codevalanche-red)]/10 px-4 py-3 text-sm font-medium text-[var(--codevalanche-red)]",
} as const

type ErrorBannerVariant = keyof typeof VARIANT_CLASS

interface ErrorBannerProps {
  children: React.ReactNode
  variant?: ErrorBannerVariant
  withIcon?: boolean
  className?: string
  role?: "alert" | "status"
}

export function ErrorBanner({
  children,
  variant = "inline",
  withIcon = false,
  className,
  role = "alert",
}: ErrorBannerProps) {
  return (
    <div className={cn(VARIANT_CLASS[variant], withIcon && "flex items-start gap-2", className)} role={role}>
      {withIcon ? <ErrorNotice className="mt-1 size-[var(--cv-icon)] shrink-0" aria-hidden="true" /> : null}
      <div className={cn(withIcon && "min-w-0 flex-1")}>{children}</div>
    </div>
  )
}
