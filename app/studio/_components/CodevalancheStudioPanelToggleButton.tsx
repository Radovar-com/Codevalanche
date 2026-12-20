import { Button } from "@/components/ui/button"
import type { ReactNode, RefObject } from "react"

export function CodevalancheStudioPanelToggleButton(input: {
  label: string
  selected: boolean
  expanded?: boolean
  controls?: string
  onClick: () => void
  buttonRef?: RefObject<HTMLButtonElement|null>
  children: ReactNode
}) {
  return (
    <Button variant="native" size="unstyled"
      ref={input.buttonRef}
      type="button"
      aria-label={input.label}
      aria-pressed={input.selected}
      aria-expanded={input.expanded}
      aria-controls={input.controls}
      title={input.label}
      onClick={input.onClick}
      className={[
        "grid h-8 w-8 place-items-center rounded-xl border text-[var(--codevalanche-neutral-600)] transition-colors",
        input.selected
          ? "border-[var(--cv-border-subtle)] bg-[var(--cv-surface-hover)] text-[var(--codevalanche-neutral-950)]"
          : "border-transparent ui-hover-surface hover:text-[var(--codevalanche-neutral-950)]",
      ].join(" ")}
    >
      {input.children}
    </Button>
  )
}
