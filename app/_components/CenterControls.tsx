"use client"

import * as React from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { SearchField } from "@/components/ui/search-field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"

interface CenterSearchInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type" | "className" | "size"> {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  className?: string
  inputClassName?: string
  clearLabel?: string
}

export const CenterSearchInput = React.forwardRef<HTMLInputElement, CenterSearchInputProps>(
  function CenterSearchInput(
    { value, onChange, placeholder, className, inputClassName, clearLabel, ...inputProps },
    ref,
  ) {
    const { t: studioT } = useCodevalancheStudioLocalization()
    const searchPlaceholder = placeholder ?? studioT("studio.componentCopy.search")
    return (
      <SearchField
        ref={ref}
        value={value}
        onValueChange={onChange}
        clearLabel={clearLabel ?? studioT("studio.componentCopy.clearSearch")}
        aria-label={inputProps["aria-label"] ?? searchPlaceholder}
        placeholder={searchPlaceholder}
        {...inputProps}
        className={cn("w-full", className)}
        inputClassName={inputClassName}
      />
    )
  },
)

interface CenterSelectOption {
  value: string
  label: string
}

interface CenterNativeSelectProps {
  value: string
  onChange: (value: string) => void
  options: CenterSelectOption[]
  className?: string
  ariaLabel?: string
}

/**
 * Form / filter select used across the V2 active platform shell.
 *
 * NOTE: despite the historical name, this control is now backed by the shadcn
 * Select primitive (Radix-based). The open dropdown therefore consumes the
 * canonical PLATFORM_OVERLAY_* token set, matching the Codevalanche Studio AI
 * Model Selector reference style instead of the OS-native select element menu.
 * The closed-trigger sizing and surface tokens are pinned to align with
 * other CenterControls (h-10, border-subtle).
 */
export function CenterNativeSelect({
  value,
  onChange,
  options,
  className,
  ariaLabel,
}: CenterNativeSelectProps) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        aria-label={ariaLabel}
        className={cn(
          "h-10 w-full min-w-[var(--cv-size-center-controls-min-w)] border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-sm text-[var(--ui-text-primary)] shadow-none focus-visible:ring-[var(--codevalanche-teal)]/35",
          className,
        )}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
