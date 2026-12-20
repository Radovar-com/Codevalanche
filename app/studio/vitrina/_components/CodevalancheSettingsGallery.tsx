"use client"

import { useState, type ComponentType } from "react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { buildCodevalancheDesktopSettingsNavigation } from "../../settings/_components/codevalancheDesktopSettingsNavigation"
import { CodevalancheSettingsCannotSaveBanner } from "../../settings/_components/CodevalancheDesktopSettingsAtoms"
import { CodevalancheSettingsSaveFeedback } from "../../settings/_components/CodevalancheSettingsSaveFeedback"
import type { CodevalancheDesktopSettingsSection } from "../../_components/codevalancheDesktopSettingsPanelModel"
import { PROJECT_SETTINGS_TAB_LABELS, projectSettingsTabs } from "../../_components/project-settings/codevalancheStudioProjectSettingsWindowModel"
import { settingsAppExamples } from "./CodevalancheSettingsAppExamples"
import { settingsToolsExamples } from "./CodevalancheSettingsToolsExamples"
import { settingsWorkspaceExamples } from "./CodevalancheSettingsWorkspaceExamples"
import { settingsProjectExamples } from "./CodevalancheSettingsProjectExamples"

type Example = { id: string; title: () => string; Preview: ComponentType }

const globalExamples: Partial<Record<CodevalancheDesktopSettingsSection, readonly Example[]>> = {
  ...settingsAppExamples, ...settingsToolsExamples, ...settingsWorkspaceExamples,
}

function SettingsSaveFeedbackExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [ready, setReady] = useState(false)
  const [saved, setSaved] = useState(false)
  if (!ready) return <CodevalancheSettingsCannotSaveBanner
    reason={settingsT("settings.common.settingsStorageIsNotWritableYet")} onRetry={() => setReady(true)} />
  return saved ? <CodevalancheSettingsSaveFeedback
    feedback={{ kind: "saved", section: "general", profileKey: null, message: { key: "settings.navigation.savedOnThisDevice" } }}
    activeSection="general" profileKey={null} />
    : <Button size="sm" variant="outline" onClick={() => setSaved(true)}>{t("studio.core.save")}</Button>
}

const saveExample = {
  id: "save-feedback", title: () => settingsT("settings.navigation.savedOnThisDevice"), Preview: SettingsSaveFeedbackExample,
}

function Examples({ examples }: { examples: readonly Example[] }) {
  return <div className="grid min-w-0 grid-cols-1 items-start gap-3 xl:grid-cols-2">
    {examples.map(({ id, title, Preview }) => (
      <Card key={id} id={`settings-${id}`} data-vitrina-example="" padding="none"
        className="min-w-0 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] target:ring-1 target:ring-[var(--cv-border)]">
        <h4 data-vitrina-example-title className="border-b border-[var(--cv-border-subtle)] px-4 py-2 text-platform-label font-semibold">
          {title()}
        </h4>
        <div className="min-w-0 p-3"><Preview /></div>
      </Card>
    ))}
  </div>
}

export function CodevalancheSettingsGallery() {
  const { t } = useCodevalancheStudioLocalization()
  const { navGroups } = buildCodevalancheDesktopSettingsNavigation({ result: null, activeSection: "general" }, "")
  return (
    <section id="settings" aria-labelledby="vitrina-settings-title" className="grid min-w-0 gap-6">
      <h2 id="vitrina-settings-title" className="text-platform-title font-semibold">{t("studio.core.settings")}</h2>
      {navGroups.flatMap(group => group.items.map(item => {
        const examples = globalExamples[item.id]
        return examples?.length ? <div key={item.id} data-vitrina-settings-surface={item.id} className="grid min-w-0 gap-2">
          <h3 className="text-platform-title-sm font-semibold">{item.label}</h3>
          <Examples examples={item.id === "general" ? [saveExample, ...examples] : examples} />
        </div> : null
      }))}
      <div className="grid min-w-0 gap-4 border-t border-[var(--cv-border-subtle)] pt-5">
        <h3 className="text-platform-title-sm font-semibold">{t("studio.projectSettings.title")}</h3>
        {projectSettingsTabs("on").map(tab => <div key={tab} id={`settings-project-tab-${tab}`} className="grid min-w-0 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] gap-2">
          <h4 className="text-platform-label font-semibold">{t(PROJECT_SETTINGS_TAB_LABELS[tab])}</h4>
          <Examples examples={settingsProjectExamples[tab]} />
        </div>)}
      </div>
    </section>
  )
}
