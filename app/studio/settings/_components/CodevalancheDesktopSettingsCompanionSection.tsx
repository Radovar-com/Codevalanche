"use client"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"

import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { CodevalancheStudioCompanionGallery } from "@/app/studio/_components/CodevalancheStudioCompanionGallery"
import { CodevalancheStudioCompanionPreview } from "@/app/studio/_components/CodevalancheStudioCompanionPreview"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"
import {
  inspectCompanionCustomSheetGeometry,
  type CompanionCustomSheetGeometry,
} from "@/lib/companion/companionCustomSprite"
import { clearCompanionScores, summarizeCompanionScores } from "@/lib/companion/companionScores"
import type { CodevalancheDesktopCompanionSettings } from "@/lib/desktop/settings/index.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"

export const CODEVALANCHE_COMPANION_SETTINGS_TEST_ID = "codevalanche-companion-settings"

/**
 * Settings > Companion (owner, 20 Oct 2026).
 *
 * Show/hide sits on the title line. Below it the chosen companion stands large,
 * with its two options (sounds, play record) right under it, and the whole
 * collection follows as a grid. Hiding the companion only takes it off the
 * composer: the collection and the options stay fully usable, so the user can
 * browse and pick while it is hidden. Position and custom sprite sheets are no
 * longer offered here; a saved position or sheet keeps working as before.
 *
 * "Clear the play record" is here and NOT in Restore Defaults, and it says what
 * it clears. Wins and streaks are something the user did, not something this
 * product configured for them, so a general "restore defaults" must not delete
 * them by surprise.
 */
export function CodevalancheDesktopSettingsCompanionSection(input: {
  settings: CodevalancheDesktopCompanionSettings
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry?: () => void
  onChange: (next: CodevalancheDesktopCompanionSettings) => void
}) {
  const [geometry, setGeometry] = useState<{ source: string; value: CompanionCustomSheetGeometry } | null>(null)
  const reduced = usePrefersReducedMotion()
  const disabled = input.isSaving || !input.canSave

  // A sprite sheet saved before import was retired still renders; its geometry
  // is decoded here so the preview and its card draw it correctly.
  useEffect(() => {
    const source = input.settings.customSprite
    if (!source || typeof window === "undefined") {
      setGeometry(null)
      return
    }
    let active = true
    const image = new window.Image()
    image.onload = () => {
      if (!active) return
      const verdict = inspectCompanionCustomSheetGeometry({
        width: image.naturalWidth,
        height: image.naturalHeight,
      })
      setGeometry(verdict.ok ? { source, value: verdict.geometry } : null)
    }
    image.onerror = () => {
      if (active) setGeometry(null)
    }
    image.src = source
    return () => {
      active = false
    }
  }, [input.settings.customSprite])

  const customGeometry = geometry?.source === input.settings.customSprite ? geometry.value : null
  const record = summarizeCompanionScores(input.settings.scores, input.settings.petId)

  return (
    <section className={SETTINGS_PAGE_CLASS} data-testid={CODEVALANCHE_COMPANION_SETTINGS_TEST_ID}>
      <div className="flex min-w-0 items-center justify-between gap-4">
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.companion.title")}</h2>
        <label className="flex shrink-0 items-center gap-3">
          <span className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.companion.enabledLabel")}</span>
          <Switch
            checked={input.settings.enabled}
            disabled={disabled}
            aria-label={settingsT("settings.companion.enabledLabel")}
            onCheckedChange={(enabled) => input.onChange({ ...input.settings, enabled })}
          />
        </label>
      </div>

      {!input.canSave && input.disabledReason ? (
        <CodevalancheSettingsCannotSaveBanner reason={input.disabledReason} onRetry={input.onRetry} />
      ) : null}

      <div className={SETTINGS_CARD_CLASS}>
        <CodevalancheStudioCompanionPreview
          petId={input.settings.petId}
          customSprite={input.settings.customSprite}
          customGeometry={customGeometry}
          reducedMotion={reduced}
        />

        <div className="min-w-0 border-t border-[var(--cv-border-subtle)] px-4 py-2">
          <div className="flex min-w-0 items-center justify-between gap-4">
            <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.companion.soundsLabel")}</div>
            <Switch
              checked={input.settings.sounds}
              disabled={disabled}
              aria-label={settingsT("settings.companion.soundsLabel")}
              onCheckedChange={(sounds) => input.onChange({ ...input.settings, sounds })}
            />
          </div>
        </div>

        <div className="min-w-0 border-t border-[var(--cv-border-subtle)] px-4 py-2">
          <div className="flex min-w-0 items-center justify-between gap-4">
            <div className="min-w-0">
              <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.companion.scoresLabel")}</div>
              <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
                {record.plays === 0
                  ? settingsT("settings.companion.scoresEmpty")
                  : settingsT("settings.companion.scoresSummary", {
                      plays: record.plays,
                      wins: record.wins,
                      streak: record.bestStreak,
                    })}
              </p>
            </div>
            {/* Nothing to clear means no button, rather than a greyed one. */}
            {record.plays > 0 ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={disabled}
                onClick={() =>
                  input.onChange({
                    ...input.settings,
                    scores: clearCompanionScores(input.settings.scores, input.settings.petId),
                  })}
              >
                {settingsT("settings.companion.scoresClear")}
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      <div className={SETTINGS_GROUP_CLASS}>
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.companion.galleryLabel")}</h3>
        {/* Only the live fact: when the system asks for reduced motion the previews hold still. */}
        {reduced ? (
          <p className="text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.companion.galleryReducedMotion")}
          </p>
        ) : null}
        <CodevalancheStudioCompanionGallery
          selectedPetId={input.settings.petId}
          customSprite={input.settings.customSprite}
          customGeometry={customGeometry}
          disabled={disabled}
          onSelect={(petId) => input.onChange({ ...input.settings, petId })}
        />
      </div>
    </section>
  )
}
