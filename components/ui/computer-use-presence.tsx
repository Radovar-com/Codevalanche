"use client"

/**
 * What the person sees on the desktop while an agent controls the computer
 * (Maintainer, 26 Nov 2026: "nu se vede acel glow contur pe marginea ecranului și
 * nu apare nici mesaj de stop"). Like Claude and Codex:
 *
 * - `ComputerUseScreenGlow`: a soft light along every edge of a screen. It
 *   draws nothing in the middle and takes no clicks; the desktop shell shows
 *   it in a click-through window that screenshots leave out.
 * - `ComputerUseStopBar`: a small pill at the top of the screen: who is in
 *   control, and one Stop button that also shows its key, Esc.
 *
 * Every word comes from the caller, already localized. Styles live in
 * app/styles/ui-library.css under `.cv-cu-presence-*`.
 */

import { Square } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { cn } from "@/lib/utils"

export function ComputerUseScreenGlow({ className }: { className?: string }) {
  return (
    <div aria-hidden="true" data-testid="computer-use-screen-glow" className={cn("cv-cu-presence-glow", className)}>
      <div className="cv-cu-presence-glow-edge" />
    </div>
  )
}

export function ComputerUseStopBar(input: {
  /** "Codex is using your computer", already localized. */
  label: string
  /** The localized name of the Esc key, shown inside Stop. */
  escapeKey: string
  stopLabel: string
  /** A Stop that did not take; the bar keeps Stop to try again. */
  error?: string | null
  onStop: () => void
  className?: string
}) {
  return (
    <div role="status" data-testid="computer-use-stop-bar" className={cn("cv-cu-presence-bar", input.className)}>
      <span aria-hidden="true" className="cv-cu-presence-bar-dot" />
      <span className="cv-cu-presence-bar-label" title={input.error || input.label}>
        {input.error || input.label}
      </span>
      <Button
        type="button"
        variant="unstyled"
        size="unstyled"
        data-testid="computer-use-stop-bar-stop"
        onClick={input.onStop}
        className="cv-cu-presence-bar-stop ui-hover-destructive"
      >
        <Square aria-hidden="true" className="cv-cu-presence-bar-stop-icon size-3 fill-current" />
        {input.stopLabel}
        <Kbd className="cv-cu-presence-bar-key">{input.escapeKey}</Kbd>
      </Button>
    </div>
  )
}
