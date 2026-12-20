"use client"

/**
 * Codevalanche Companion — the picker, with the pets actually alive in it.
 *
 * ONE TICKER FOR THE WHOLE GALLERY. Ten cards each running their own animation
 * loop would be ten `requestAnimationFrame` chains inside a settings dialog.
 * Every card shows the same idle animation, so the gallery ticks ONCE and hands
 * the current frame down; the cards are pure.
 *
 * WHY THIS LIVES OUTSIDE `settings/_components`. The Settings route's copy
 * census scans every file in that folder and requires each visible string to be
 * a settings locale key. Pet NAMES are proper nouns that must not be translated
 * (see companionPetCatalog.ts) and the personality lines are Studio keys, so the
 * gallery belongs on the Studio side of that boundary and the settings section
 * imports it.
 */

import type { CSSProperties } from "react"
import { Check } from "@/components/ui/icons"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import {
  COMPANION_CUSTOM_PET_ID,
  COMPANION_PET_CATALOG,
} from "@/lib/companion/companionPetCatalog"
import { getCompanionAnimation } from "@/lib/companion/companionPetAnimation"
import type { CompanionCustomSheetGeometry } from "@/lib/companion/companionCustomSprite"

import { CodevalancheStudioCompanionSprite } from "./CodevalancheStudioCompanionSprite"
import { useCodevalancheStudioCompanionTicker } from "./useCodevalancheStudioCompanionTicker"

const t = (key: string) => studioT(key as CodevalancheStudioLocaleKey)

const CODEVALANCHE_COMPANION_GALLERY_TEST_ID = "codevalanche-companion-gallery"

export function CodevalancheStudioCompanionGallery(props: {
  readonly selectedPetId: string
  readonly customSprite: string | null
  readonly customGeometry: CompanionCustomSheetGeometry | null
  readonly disabled?: boolean
  readonly onSelect: (petId: string) => void
}) {
  const reduced = usePrefersReducedMotion()
  const tick = useCodevalancheStudioCompanionTicker({
    animation: getCompanionAnimation("idle"),
    reducedMotion: reduced,
  })

  const cards = [
    ...COMPANION_PET_CATALOG.map((entry) => ({
      id: entry.id,
      name: entry.name,
      personality: t(entry.personalityKey),
      accent: entry.accent,
    })),
    ...(props.customSprite
      ? [
          {
            id: COMPANION_CUSTOM_PET_ID,
            name: t("studio.companion.customName"),
            personality: t("studio.companion.customPersonality"),
            accent: "#8892a6",
          },
        ]
      : []),
  ]

  return (
    <div
      role="radiogroup"
      data-testid={CODEVALANCHE_COMPANION_GALLERY_TEST_ID}
      className="grid grid-cols-2 gap-2 sm:grid-cols-3"
    >
      {cards.map((card) => {
        const selected = card.id === props.selectedPetId
        return (
          <button
            key={card.id}
            type="button"
            role="radio"
            aria-checked={selected}
            data-companion-card={card.id}
            disabled={props.disabled}
            onClick={() => props.onSelect(card.id)}
            className={[
              "group relative flex min-w-0 flex-col items-center overflow-hidden rounded-xl border p-2 text-center transition-[border-color,background-color,box-shadow] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-brand-accent)] disabled:cursor-not-allowed",
              selected
                ? "border-[var(--companion-accent,var(--ui-brand-accent))] bg-[var(--codevalanche-accent-soft)] shadow-[inset_0_0_0_1px_var(--companion-accent,var(--ui-brand-accent))]"
                : "border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] enabled:hover:border-[var(--companion-accent,var(--ui-brand-accent))] enabled:hover:bg-[var(--ui-bg-surface-hover)]",
              props.disabled ? "opacity-60" : "",
            ].join(" ")}
            style={{ "--companion-accent": card.accent } as CSSProperties}
          >
            {selected ? <span aria-hidden="true" className="absolute right-2 top-2 flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full bg-[var(--companion-accent,var(--ui-brand-accent))] text-[var(--cv-color-companion-surface)]"><Check size="md" /></span> : null}
            <span aria-hidden="true" className="relative mb-2 flex h-16 w-full items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--companion-accent,var(--ui-brand-accent))_7%,transparent)]">
            <span className="absolute bottom-1.5 h-1 w-8 rounded-full bg-[color-mix(in_srgb,var(--companion-accent,var(--ui-brand-accent))_20%,transparent)]" />
            <span className="relative motion-safe:transition-transform motion-safe:duration-200 motion-safe:group-hover:-translate-y-1">
            <CodevalancheStudioCompanionSprite
              petId={card.id}
              mood="idle"
              frame={tick.frame}
              frameIndex={tick.frameIndex}
              size={60}
              customSprite={props.customSprite}
              customGeometry={props.customGeometry}
            />
            </span>
            </span>
            <span className="text-platform-body font-semibold tracking-tight text-[var(--codevalanche-neutral-900)]">
              {card.name}
            </span>
            <span className="mt-1 line-clamp-2 text-platform-caption text-[var(--codevalanche-neutral-600)]">
              {card.personality}
            </span>
          </button>
        )
      })}
    </div>
  )
}
