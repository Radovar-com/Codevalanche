"use client"

import { CodevalancheSettingsRow } from "@/app/studio/settings/_components/CodevalancheSettingsRow"

import { Switch } from "@/components/ui/switch"
import { useCodevalancheStudioActivitySettings } from "@/app/studio/_components/codevalancheStudioActivitySettings"
import {
  listCodevalancheActivityInboxModuleRows,
} from "@/lib/ui/activity-inbox-copy.ts"
import {
  isCodevalancheActivityInboxModuleVisible,
  type CodevalancheActivityInboxModuleGroup,
} from "@/lib/ui/activity-inbox-preferences.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { asCodevalancheSettingsTranslationKey as settingsKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"



const MODULE_GROUPS: readonly CodevalancheActivityInboxModuleGroup[] = [
  "workspace",
  "conversation",
  "codevalanche",
]

export function CodevalancheDesktopSettingsActivityInboxSection() {
  const { preferences, setModuleVisible, setPanelDefaultOpen } = useCodevalancheStudioActivitySettings()

  return (
    <div className={SETTINGS_PAGE_CLASS}>
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.activityInbox.title")}</h2>

      <div className={SETTINGS_CARD_CLASS}>
        <ActivityInboxToggleRow
          title={settingsT("settings.activityInbox.defaultOpen.label")}
          description={settingsT("settings.activityInbox.defaultOpen.description")}
          checked={preferences.panelDefaultOpen}
          onCheckedChange={setPanelDefaultOpen}
        />
      </div>

      {MODULE_GROUPS.map((group) => (
        <section key={group} className={SETTINGS_GROUP_CLASS}>
          <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
            {settingsT(settingsKey(`settings.activityInbox.groups.${group}.label`))}
          </h3>
          <div className={SETTINGS_CARD_CLASS}>
            {listCodevalancheActivityInboxModuleRows(group).map((row) => (
              <ActivityInboxToggleRow
                key={row.id}
                title={settingsT(settingsKey(`settings.activityInbox.modules.${row.id}.label`))}
                description={settingsT(settingsKey(`settings.activityInbox.modules.${row.id}.description`))}
                checked={isCodevalancheActivityInboxModuleVisible(preferences, row.id)}
                onCheckedChange={(checked) => setModuleVisible(row.id, checked)}
              />
            ))}
          </div>
        </section>
      ))}
      {/* Task activity has no switch on purpose: it is the reason the overlay exists. The paragraph
          that used to say so here is retired explainer copy (owner, 12 Oct 2026). */}
    </div>
  )
}

export function ActivityInboxToggleRow(input: {
  title: string
  description: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <CodevalancheSettingsRow title={input.title} description={input.description}>
      <Switch
        checked={input.checked}
        aria-label={input.title}
        onCheckedChange={input.onCheckedChange}
      />
    </CodevalancheSettingsRow>
  )
}
