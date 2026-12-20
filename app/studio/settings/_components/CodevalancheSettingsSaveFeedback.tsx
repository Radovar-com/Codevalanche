"use client"

import type { CodevalancheDesktopSettingsSection } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import type { CodevalancheSettingsPreferenceReceipt } from "@/lib/contracts/settings/codevalancheSettingsSaveFeedbackContract"
import { translateCodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"

export type CodevalancheSettingsSaveFeedback = CodevalancheSettingsPreferenceReceipt<CodevalancheDesktopSettingsSection>

/** A preference receipt belongs to the section and identity that requested it. */
export function CodevalancheSettingsSaveFeedback(input: {
  feedback: CodevalancheSettingsSaveFeedback | null
  activeSection: CodevalancheDesktopSettingsSection
  profileKey: string | null
}) {
  const feedback = input.feedback
  if (!feedback || feedback.section !== input.activeSection || feedback.profileKey !== input.profileKey
    || input.activeSection === "providers" || input.activeSection === "localAi") return null
  return (
    <div role={feedback.kind === "error" ? "alert" : "status"}
      className="px-4 py-2 text-platform-caption text-[var(--cv-fg-muted)] [overflow-wrap:anywhere] sm:px-6">
      {translateCodevalancheSettingsMessage(feedback.message)}
    </div>
  )
}
