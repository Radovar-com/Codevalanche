"use client"

import { useEffect, useRef, type CSSProperties } from "react"

import { consumeFirstEntry } from "@/lib/desktop/notifications/desktopSounds"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { ProviderIcon } from "@/app/studio/_components/ProviderIcon"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocalization.ts"


/**
 * The first second of Codevalanche (Maintainer, 10 Dec 2026): one line, one button,
 * over the avalanche the Welcome stands on. "Get started" (or Esc) hands over
 * to the Welcome window in the same scene, so the first run reads as one
 * motion rather than a splash and then a form.
 *
 * It owns no backdrop: the Welcome draws the avalanche once, under both, so
 * the snow keeps falling through the hand-over instead of restarting.
 */
export function CodevalancheFirstRunIntro(input: {
  readonly studioT: (key: CodevalancheStudioLocaleKey) => string
  readonly onStart: () => void
}) {
  const withSound = useRef<HTMLInputElement>(null)
  const startRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => { startRef.current?.focus({ preventScroll: true }) }, [])
  return (
    <div
      data-testid="codevalanche-first-run-intro"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return
        event.preventDefault()
        event.stopPropagation()
        consumeFirstEntry(false)
        input.onStart()
      }}
      className="cv-first-run-intro absolute inset-0 z-10 flex flex-col items-center justify-center gap-6 px-6 text-center"
    >
      {INTRO_MARKS.map((mark) => (
        <span
          key={mark.provider}
          aria-hidden
          data-intro-mark={mark.provider}
          className="cv-first-run-intro-mark codevalanche-onboarding-figure-float"
          style={{ insetInlineStart: mark.x, top: mark.y, "--cv-first-run-mark-tilt": mark.tilt, animationDelay: mark.delay } as CSSProperties}
        >
          <ProviderIcon provider={mark.provider} className="size-[var(--cv-icon-lg)]" />
        </span>
      ))}
      <img src="/app-icons/codevalanche-app-icon-default.svg" alt="" width={72} height={72} className="h-[var(--cv-size-signin-mark)] w-[var(--cv-size-signin-mark)]" />
      <h1 className="max-w-[min(100%,46rem)] text-balance text-platform-h1 font-semibold tracking-tight text-[var(--ui-text-primary)]">
        {input.studioT("studio.onboarding.welcome.title")}
      </h1>
      <p className="max-w-[min(100%,34rem)] text-platform-body-md text-[var(--ui-text-muted)]">
        {input.studioT("studio.onboarding.welcome.lead")}
      </p>
      <Button
        ref={startRef}
        type="button"
        data-testid="codevalanche-first-run-start"
        onClick={() => { consumeFirstEntry(withSound.current?.checked === true); input.onStart() }}
        className="h-[var(--cv-control-lg)] rounded-full px-8 text-platform-body-md font-semibold"
      >
        {input.studioT("studio.onboarding.intro.start")}
      </Button>
      <label className="flex items-center gap-2 text-platform-caption text-[var(--ui-text-primary)]">
        <Checkbox ref={withSound} defaultChecked={false} />
        {settingsT("settings.surface.soundFirstEntry")}
      </label>
      <p aria-hidden className="absolute bottom-6 end-8 text-platform-caption text-[var(--ui-text-muted)]">
        {input.studioT("studio.onboarding.intro.skipHint")}
      </p>
    </div>
  )
}

/** The AIs it runs, drifting around the line. Positions are logical (inline start), so RTL mirrors them. */
const INTRO_MARKS = [
  { provider: "anthropic-cli", x: "14%", y: "22%", tilt: "-7deg", delay: "-1s" },
  { provider: "codex", x: "80%", y: "18%", tilt: "6deg", delay: "-3s" },
  { provider: "gemini", x: "20%", y: "70%", tilt: "5deg", delay: "-4.5s" },
  { provider: "lmstudio", x: "76%", y: "66%", tilt: "-5deg", delay: "-2s" },
] as const
