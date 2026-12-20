"use client"

import type { CodevalancheTextDirection } from "./codevalancheStudioDirection.ts"

export function CodevalancheStudioModelPickerAutoToggle(input: {
  checked: boolean
  direction: CodevalancheTextDirection
  className?: string
  testId?: string
}) {
  const distance = input.checked ? 18 : 2
  const signedDistance = input.direction === "rtl" ? -distance : distance
  return (
    <span
      aria-hidden="true"
      dir={input.direction}
      data-testid={input.testId || "codevalanche-model-picker-auto-toggle"}
      className={`relative block h-5 w-9 shrink-0 rounded-full transition-colors ${input.className || ""}`}
      style={{ position: "relative", display: "block", width: 36, height: 20 }}
    >
      <span
        data-slot="model-picker-auto-thumb"
        data-testid="codevalanche-model-picker-auto-toggle-thumb"
        className="absolute start-0 top-0.5 block h-4 w-4 rounded-full bg-[var(--cv-surface)] shadow-sm transition-transform"
        style={{
          position: "absolute",
          display: "block",
          insetInlineStart: 0,
          top: 2,
          width: 16,
          height: 16,
          transform: `translateX(${signedDistance}px)`,
        }}
      />
    </span>
  )
}
