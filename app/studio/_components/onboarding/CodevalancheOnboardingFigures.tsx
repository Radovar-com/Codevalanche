"use client"

import type { CSSProperties } from "react"

import type { CodevalancheOnboardingSlideId } from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"
import { ProviderIcon } from "@/app/studio/_components/ProviderIcon"

/**
 * The one picture in the guide: Codevalanche in the middle, and around it the
 * AIs it runs, each drawn with its own mark.
 *
 * FINAL DESIGN (owner, 14 Nov 2026). The guide used to carry a miniature per
 * slide (a small composer, a small folder, a small diff). They were stills of
 * the product standing where the product's real rows now are, so every slide
 * but the welcome dropped its picture and shows the rows themselves. The
 * welcome has nothing to do yet, and says the one thing a first-time user
 * needs to see: the assistants they already know, working from one place.
 *
 * REAL MARKS, NOT DRAWINGS. Every tile is `ProviderIcon`, the same component
 * the model picker and Settings draw, so a brand that changes there changes
 * here. The orbit claims nothing about this computer: which of them are
 * connected is the next slide's job, from a live read.
 *
 * MOTION IS A CLASS, NOT A SCRIPT: the float is a CSS keyframe in globals.css,
 * stopped under `prefers-reduced-motion` by the global guard.
 */
export function CodevalancheOnboardingFigure(input: {
  readonly slideId: CodevalancheOnboardingSlideId
}) {
  return input.slideId === "welcome" ? <WelcomeFigure /> : null
}

/** Inner ring first, then the outer ring; angles in degrees, clockwise from the top. */
const ORBIT = [
  { provider: "codex", ring: 0, angle: 60 },
  { provider: "anthropic-cli", ring: 0, angle: 300 },
  { provider: "gemini", ring: 0, angle: 180 },
  { provider: "grok", ring: 1, angle: 95 },
  { provider: "deepseek", ring: 1, angle: 355 },
  { provider: "moonshot", ring: 1, angle: 222 },
  { provider: "zai", ring: 1, angle: 272 },
  { provider: "lmstudio", ring: 1, angle: 140 },
] as const

function WelcomeFigure() {
  return (
    <div
      aria-hidden
      data-testid="codevalanche-onboarding-figure"
      className="codevalanche-onboarding-figure codevalanche-onboarding-orbit"
    >
      <span className="codevalanche-onboarding-orbit-ring" data-ring="0" />
      <span className="codevalanche-onboarding-orbit-ring" data-ring="1" />
      <span className="codevalanche-onboarding-orbit-core codevalanche-onboarding-figure-float">
        {/* Use the same generated app tile as the sign-in screen. */}
        <img src="/app-icons/codevalanche-app-icon-default.svg" alt="" width={72} height={72} />
      </span>
      {ORBIT.map((entry) => (
        <span
          key={entry.provider}
          data-figure-provider={entry.provider}
          className="codevalanche-onboarding-orbit-tile"
          style={{ "--orbit-angle": `${entry.angle}deg`, "--orbit-radius": entry.ring === 0 ? "var(--orbit-inner)" : "var(--orbit-outer)" } as CSSProperties}
        >
          <ProviderIcon provider={entry.provider} className="size-[var(--cv-icon-lg)]" />
        </span>
      ))}
    </div>
  )
}
