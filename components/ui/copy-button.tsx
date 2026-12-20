"use client"

import { useEffect, useRef, useState } from "react"
import { Check, Copy } from "@/components/ui/icons"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"

/**
 * Copies text and confirms in place: the icon turns into a check and a small
 * "Copied" bubble rises, then both return. The button never changes size.
 * Labels are the caller's, localized. A failed copy simply does not confirm.
 */
export function CopyButton({ value, label, copiedLabel, size = "md", onCopied, className }: {
  /** The text, or a function that returns it at click time. */
  value: string | (() => string)
  label: string
  copiedLabel: string
  size?: "sm" | "md"
  onCopied?: () => void
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  async function copy() {
    try {
      await navigator.clipboard.writeText(typeof value === "function" ? value() : value)
    } catch {
      return
    }
    setCopied(true)
    onCopied?.()
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(false), 1500)
  }

  return (
    <button
      type="button"
      data-slot="copy-button"
      aria-label={copied ? copiedLabel : label}
      title={label}
      onClick={() => { void copy() }}
      data-swapped={copied ? "" : undefined}
      className={cn(
        "cv-control cv-press cv-swap ui-hover-surface shrink-0 rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)]",
        size === "sm" ? "size-[var(--cv-control-sm)]" : "size-[var(--cv-control-md)]",
        PLATFORM_FOCUS_RING_CLASS,
        className,
      )}
    >
      <Copy data-swap="a" aria-hidden="true" className="size-[var(--cv-icon)]" />
      <Check data-swap="b" aria-hidden="true" className="size-[var(--cv-icon)] text-[var(--cv-success)]" />
      <span aria-hidden="true" className="cv-bubble rounded-[var(--cv-radius-control)] bg-[var(--cv-fg)] px-2 py-1 text-platform-caption font-semibold text-[var(--cv-bg)]">{copiedLabel}</span>
      <span className="sr-only" aria-live="polite">{copied ? copiedLabel : ""}</span>
    </button>
  )
}
