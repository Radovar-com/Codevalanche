"use client"

import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import type { ReactNode } from "react"
import { CodevalancheDesktopSettingsLanguageSection } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsLanguageSection"
import { CodevalancheDesktopSettingsComposerSection } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection"
import type { CodevalancheDesktopLocalizationSettings } from "@/lib/desktop/localization/index.ts"
import type { CodevalancheDesktopComposerSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import type { BrowserRemoteSettingsPolicy } from "@/lib/browser-remote/browserRemoteSettingsPolicy"
import { SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"

export interface BrowserRemoteViewerPreferences {
  readonly localization: CodevalancheDesktopLocalizationSettings
  readonly saving: boolean
  readonly writable: boolean
  readonly error?: string | null
  /** Must persist in this browser's viewer store, never the PC settings writer. */
  readonly onLocalizationChange: (next: CodevalancheDesktopLocalizationSettings) => void
}

export function BrowserRemoteGeneralSettings(input: {
  policy: BrowserRemoteSettingsPolicy
  viewer: BrowserRemoteViewerPreferences
  pcName: string | null
  composer: CodevalancheDesktopComposerSettings | null
  composerCapabilities?: { nativeSteering: boolean; safeQuestionResume: boolean }
  pcWritable: boolean
  pcSaving: boolean
  pcError: string | null
  onComposerChange: (next: CodevalancheDesktopComposerSettings) => void
  /** Existing model preferences component, supplied from actual host model authority. */
  modelPreferences?: ReactNode
}) {
  const { translator } = useCodevalancheLocalization()
  const t = translator.t
  const viewerError = input.viewer.error === "read_failed"
    ? t("browserRemote.viewerPreferencesReadFailed")
    : input.viewer.error === "save_failed"
      ? t("browserRemote.viewerPreferencesSaveFailed")
      : null
  return <div className={SETTINGS_PAGE_CLASS}>
    <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.common.general")}</h2>
    <div data-settings-preference-scope="viewer" className={SETTINGS_GROUP_CLASS}>
      <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("browserRemote.thisBrowser")}</p>
      <CodevalancheDesktopSettingsLanguageSection settings={input.viewer.localization}
        isSaving={input.viewer.saving} canSave={input.viewer.writable}
        disabledReason={viewerError} onChange={input.viewer.onLocalizationChange} />
    </div>
    {input.policy.composer === true || input.policy.modelPreferences === true ? <div data-settings-preference-scope="pc" className={SETTINGS_GROUP_CLASS}>
      <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{input.pcName ? t("browserRemote.pcName", { pcName: input.pcName }) : t("browserRemote.pcIdentityUnavailable")}</p>
      {input.policy.composer === true && input.composer && input.composerCapabilities ?
        <CodevalancheDesktopSettingsComposerSection settings={input.composer} isSaving={input.pcSaving}
          canSave={input.pcWritable} disabledReason={input.pcError}
          harnessCapabilities={input.composerCapabilities} onChange={input.onComposerChange} /> : null}
      {input.policy.composer === true && (!input.composer || !input.composerCapabilities) ?
        <p role="status" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("browserRemote.composerUnavailable")}</p> : null}
      {input.policy.modelPreferences === true ? input.modelPreferences ??
        <p role="status" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("browserRemote.modelUnavailable")}</p> : null}
      {input.pcError ? <p role="alert" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{input.pcError}</p> : null}
    </div> : null}
  </div>
}
