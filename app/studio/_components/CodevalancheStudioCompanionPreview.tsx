"use client"

/**
 * Codevalanche Companion — the chosen pet, shown large at the top of
 * Settings > Companion (owner, 20 Oct 2026: "the selected one big, the list
 * below").
 *
 * Same renderer and frames as the composer and the gallery, so the big preview
 * is exactly the pet the user gets. It lives on the Studio side for the same
 * reason the gallery does: pet names are proper nouns and personalities are
 * Studio keys, which the Settings copy census does not accept.
 *
 * The reduced-motion preference comes in as a prop rather than from its own
 * media-query subscription: the settings section already owns one.
 */

import type { CSSProperties } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { COMPANION_CUSTOM_PET_ID, findCompanionPet } from "@/lib/companion/companionPetCatalog"
import { getCompanionAnimation } from "@/lib/companion/companionPetAnimation"
import type { CompanionCustomSheetGeometry } from "@/lib/companion/companionCustomSprite"

import { CodevalancheStudioCompanionSprite } from "./CodevalancheStudioCompanionSprite"
import { useCodevalancheStudioCompanionTicker } from "./useCodevalancheStudioCompanionTicker"

const t = (key: string) => studioT(key as CodevalancheStudioLocaleKey)

const CODEVALANCHE_COMPANION_PREVIEW_TEST_ID = "codevalanche-companion-preview"

export function CodevalancheStudioCompanionPreview(props: {
  readonly petId: string
  readonly customSprite: string | null
  readonly customGeometry: CompanionCustomSheetGeometry | null
  readonly reducedMotion: boolean
}) {
  const tick = useCodevalancheStudioCompanionTicker({
    animation: getCompanionAnimation("idle"),
    reducedMotion: props.reducedMotion,
  })
  const entry = findCompanionPet(props.petId)
  const isCustom = props.petId === COMPANION_CUSTOM_PET_ID && Boolean(props.customSprite)
  const name = isCustom ? t("studio.companion.customName") : entry?.name ?? ""
  const personality = isCustom ? t("studio.companion.customPersonality") : entry ? t(entry.personalityKey) : ""
  const accent = isCustom ? "#8892a6" : entry?.accent ?? "var(--cv-accent)"

  return (
    <div
      data-testid={CODEVALANCHE_COMPANION_PREVIEW_TEST_ID}
      data-companion-preview={props.petId}
      className="flex min-w-0 flex-col items-center px-6 pb-4 pt-4 text-center"
      style={{ "--companion-accent": accent } as CSSProperties}
    >
      <span
        aria-hidden="true"
        className="relative flex h-32 w-full max-w-xs items-center justify-center rounded-2xl bg-[color-mix(in_srgb,var(--companion-accent,var(--cv-accent))_9%,transparent)]"
      >
        <span className="absolute bottom-3 h-1.5 w-16 rounded-full bg-[color-mix(in_srgb,var(--companion-accent,var(--cv-accent))_22%,transparent)]" />
        <span className="relative">
          <CodevalancheStudioCompanionSprite
            petId={props.petId}
            mood="idle"
            frame={tick.frame}
            frameIndex={tick.frameIndex}
            size={104}
            customSprite={props.customSprite}
            customGeometry={props.customGeometry}
          />
        </span>
      </span>
      <span className="mt-3 text-platform-h3 font-semibold tracking-tight text-[var(--codevalanche-neutral-900)]">
        {name}
      </span>
      <span className="mt-1 max-w-sm text-platform-caption text-[var(--codevalanche-neutral-600)]">
        {personality}
      </span>
    </div>
  )
}
