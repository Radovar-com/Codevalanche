"use client"

import type { ComponentProps } from "react"
import { Search, X } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export type SearchFieldProps = Omit<ComponentProps<"input">, "value" | "onChange" | "size"> & {
  value: string
  onValueChange: (value: string) => void
  /** Localized label. Omit to leave clearing to the input's ordinary editing. */
  clearLabel?: string
  size?: "sm" | "default"
  inputClassName?: string
}

/**
 * The compact search keeps its established border and clear-control geometry.
 * Standard search fields use the same focus edge as Input.
 */
const SEARCH_FIELD_FOCUS_CLASS = "focus-visible:border-[var(--cv-border)] focus-visible:ring-0"

/** Shared search chrome; callers own filtering, keyboard commands and labels. */
export function SearchField({ value, onValueChange, clearLabel, size = "default", className, inputClassName, ...props }: SearchFieldProps) {
  return (
    <div data-slot="search-field" className={cn("relative min-w-0", className)}>
      <Search aria-hidden className="cv-search-icon pointer-events-none absolute start-[var(--cv-space-2)] top-1/2 z-10 size-[var(--cv-icon)] -translate-y-1/2 text-[var(--cv-fg-muted)]" />
      <Input
        {...props}
        type="search"
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        className={cn("ps-[calc(var(--cv-icon)+var(--cv-space-4))] pe-[calc(var(--cv-icon)+var(--cv-space-4))] [&::-webkit-search-cancel-button]:appearance-none", size === "sm" && SEARCH_FIELD_FOCUS_CLASS, inputClassName)}
      />
      {clearLabel && value && !props.disabled && !props.readOnly ? (
        <Button
          type="button" variant="ghost" size="icon-sm" aria-label={clearLabel}
          className={cn("absolute end-[var(--cv-space-1)] top-1/2 size-[var(--cv-control-sm)] -translate-y-1/2", size === "sm" && "rounded-[var(--cv-radius-control)] border-0")}
          onClick={(event) => {
            onValueChange("")
            event.currentTarget.parentElement?.querySelector("input")?.focus()
          }}
        ><X aria-hidden className="size-[var(--cv-icon)]" /></Button>
      ) : null}
    </div>
  )
}
