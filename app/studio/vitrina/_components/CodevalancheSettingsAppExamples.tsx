"use client"

import { useState, type ComponentProps, type ComponentType } from "react"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "../../_components/codevalancheStudioErrors.ts"
import { CodevalancheProfileActivityHeatmap } from "@/app/studio/_components/CodevalancheProfileActivityHeatmap"
import { CodevalancheStudioCompanionGallery } from "@/app/studio/_components/CodevalancheStudioCompanionGallery"
import { CodevalancheStudioCompanionPreview } from "@/app/studio/_components/CodevalancheStudioCompanionPreview"
import { findCodevalancheAppearanceControlRow, listCodevalancheAppearanceControlRows } from "@/app/studio/_components/codevalancheAppearanceSettingsModel"
import { buildCodevalancheProfileHeatmapModel, buildCodevalancheProfileTiles, type CodevalancheProfileStatsInput } from "@/app/studio/_components/codevalancheProfileSettingsModel"
import { AppearanceModeControl, AppearanceNumberControl } from "@/app/studio/settings/_components/CodevalancheAppearanceSettingsPanel"
import { CodevalancheComposerPredictionRow } from "@/app/studio/settings/_components/CodevalancheComposerPredictionSetting"
import { CodevalancheDesktopQuickAskSettingsCard } from "@/app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard"
import { ActivityInboxToggleRow } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsActivityInboxSection"
import { CodevalancheDesktopSettingsLanguageSection } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsLanguageSection"
import { CodevalancheKeepAwakeSettingRow } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPowerSection"
import { CodevalancheKeyboardShortcutRowView, listCodevalancheShortcutConditionChoices } from "@/app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel"
import { CodevalancheProfileStatTile } from "@/app/studio/settings/_components/CodevalancheProfileSettingsPanel"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"
import { COMPANION_DEFAULT_PET_ID } from "@/lib/companion/companionPetCatalog"
import { createDefaultCodevalancheDesktopQuickAskSettings } from "@/lib/desktop/codevalancheDesktopQuickAsk"
import { createDefaultCodevalancheDesktopLocalizationSettings } from "@/lib/desktop/localization/index.ts"
import { createDefaultCodevalancheDesktopComposerSettings, createDefaultCodevalancheDesktopPowerSettings } from "@/lib/desktop/settings/index.ts"
import { getCodevalancheLocalizationSnapshot } from "@/lib/localization/codevalancheLocalizationRuntime"
import { asCodevalancheSettingsTranslationKey as settingsKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import {
  clearCodevalancheKeyboardBinding,
  EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  formatCodevalancheKeyboardConditionText,
  listCodevalancheKeyboardRowConflicts,
  parseCodevalancheKeyboardConditionText,
  resolveCodevalancheKeyboardShortcutRow,
  setCodevalancheKeyboardBinding,
} from "@/lib/ui/keyboard-keymap"
import { listCodevalancheKeyboardShortcuts } from "@/lib/ui/keyboard-shortcuts"
import {
  CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES,
  isCodevalancheActivityInboxModuleVisible,
  setCodevalancheActivityInboxModuleVisible,
  setCodevalancheActivityInboxPanelDefaultOpen,
} from "@/lib/ui/activity-inbox-preferences"
import { SETTINGS_CARD_CLASS } from "@/lib/ui/settings-layout-styles"
import { DEFAULT_CODEVALANCHE_THEME_STATE, setCodevalancheThemePreference } from "@/lib/ui/theme-state"
import { DEFAULT_CHAT_FONT_SIZE_PX, MAX_CHAT_FONT_SIZE_PX, MIN_CHAT_FONT_SIZE_PX } from "@/lib/ui/typography-scale"

function LanguageClockPreview() {
  const [settings, setSettings] = useState(createDefaultCodevalancheDesktopLocalizationSettings)
  return <CodevalancheDesktopSettingsLanguageSection settings={settings} isSaving={false} canSave onChange={setSettings} />
}

function ActivityModulePreview() {
  const [preferences, setPreferences] = useState(CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES)
  return <div className={SETTINGS_CARD_CLASS}>
    <ActivityInboxToggleRow
      title={settingsT("settings.activityInbox.defaultOpen.label")}
      description={settingsT("settings.activityInbox.defaultOpen.description")}
      checked={preferences.panelDefaultOpen}
      onCheckedChange={checked => setPreferences(current => setCodevalancheActivityInboxPanelDefaultOpen(current, checked))}
    />
    <ActivityInboxToggleRow
      title={settingsT("settings.activityInbox.modules.repository.label")}
      description={settingsT("settings.activityInbox.modules.repository.description")}
      checked={isCodevalancheActivityInboxModuleVisible(preferences, "repository")}
      onCheckedChange={checked => setPreferences(current => setCodevalancheActivityInboxModuleVisible(current, "repository", checked))}
    />
  </div>
}

function ComposerPredictionPreview() {
  const [checked, setChecked] = useState(() => createDefaultCodevalancheDesktopComposerSettings().nextMessageSuggestion !== false)
  return <div className={SETTINGS_CARD_CLASS}>
    <CodevalancheComposerPredictionRow checked={checked} onCheckedChange={setChecked} />
  </div>
}

function KeepAwakePreview() {
  const [checked, setChecked] = useState(() => createDefaultCodevalancheDesktopPowerSettings().keepAwakeDuringActiveTasks)
  return <div className={SETTINGS_CARD_CLASS}>
    <CodevalancheKeepAwakeSettingRow checked={checked} onCheckedChange={setChecked} />
  </div>
}

function AppearanceModePreview() {
  const [state, setState] = useState(DEFAULT_CODEVALANCHE_THEME_STATE)
  const row = findCodevalancheAppearanceControlRow(listCodevalancheAppearanceControlRows(state), "mode")
  return <AppearanceModeControl
    row={{ ...row, label: settingsT("settings.appearance.rows.mode.label") }}
    state={state}
    systemDark={false}
    onChange={preference => setState(current => setCodevalancheThemePreference(current, preference))}
  />
}

function AppearanceFontSizePreview() {
  const [size, setSize] = useState(DEFAULT_CHAT_FONT_SIZE_PX)
  return <AppearanceNumberControl
    value={size}
    min={MIN_CHAT_FONT_SIZE_PX}
    max={MAX_CHAT_FONT_SIZE_PX}
    commitOnBlur
    ariaLabel={settingsT("settings.appearance.rows.chatFontSize.label")}
    onChange={setSize}
    onReset={size === DEFAULT_CHAT_FONT_SIZE_PX ? undefined : () => setSize(DEFAULT_CHAT_FONT_SIZE_PX)}
  />
}

function CompanionPreview() {
  const [petId, selectPet] = useState(COMPANION_DEFAULT_PET_ID)
  const reducedMotion = usePrefersReducedMotion()
  return <div className={SETTINGS_CARD_CLASS}>
    <CodevalancheStudioCompanionPreview petId={petId} customSprite={null} customGeometry={null} reducedMotion={reducedMotion} />
    <CodevalancheStudioCompanionGallery
      selectedPetId={petId}
      customSprite={null}
      customGeometry={null}
      onSelect={selectPet}
    />
  </div>
}

type ShortcutDraft = NonNullable<ComponentProps<typeof CodevalancheKeyboardShortcutRowView>["draft"]>
type ShortcutPreviewId = "command-palette" | "slash-menu-dismiss"

function ShortcutRowPreview({ id }: { id: ShortcutPreviewId }) {
  const [keymap, setKeymap] = useState(EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP)
  const [draft, setDraft] = useState<ShortcutDraft | null>(null)
  const registryRows = listCodevalancheKeyboardShortcuts().map(row => ({
    ...row,
    label: settingsT(settingsKey(row.label)),
    description: settingsT(settingsKey(row.description)),
    rebind: row.rebind.kind === "fixed"
      ? { ...row.rebind, reason: settingsT(settingsKey(row.rebind.reason)) }
      : row.rebind,
  }))
  const row = registryRows.find(candidate => candidate.id === id)
  if (!row) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.vitrinaShortcutMissing, "Vitrina shortcut missing: " + id)
  const resolved = resolveCodevalancheKeyboardShortcutRow(row, keymap)

  function save(current: ShortcutDraft) {
    if (!current.chord) {
      setDraft({ ...current, error: settingsT("settings.shortcuts.pressKeysThenSave") })
      return
    }
    const condition = parseCodevalancheKeyboardConditionText(current.conditionText)
    if (!condition.ok) {
      const contexts = listCodevalancheShortcutConditionChoices().map(choice => choice.label).join(", ")
      setDraft({ ...current, error: settingsT("settings.shortcuts.invalidCondition", { condition: current.conditionText, contexts }) })
      return
    }
    setKeymap(previous => setCodevalancheKeyboardBinding(previous, id, { chord: current.chord, condition: condition.condition }))
    setDraft(null)
  }

  return <div className={SETTINGS_CARD_CLASS}>
    <CodevalancheKeyboardShortcutRowView
      row={{ ...row, chords: resolved.chords }}
      platform="other"
      keymap={keymap}
      registryRows={registryRows}
      draft={draft}
      customised={resolved.customised}
      conflicts={listCodevalancheKeyboardRowConflicts(registryRows, keymap, id, "other")}
      rivalLabels={[]}
      onEdit={() => setDraft({
        rowId: id,
        chord: resolved.customised ? resolved.chords[0] ?? null : null,
        conditionText: formatCodevalancheKeyboardConditionText(resolved.condition),
        error: null,
      })}
      onDraftChange={setDraft}
      onCancel={() => setDraft(null)}
      onSave={save}
      onReset={() => {
        setKeymap(previous => clearCodevalancheKeyboardBinding(previous, id))
        setDraft(null)
      }}
      onRemove={() => {
        setKeymap(previous => setCodevalancheKeyboardBinding(previous, id, { chord: null, condition: resolved.condition }))
        setDraft(null)
      }}
    />
  </div>
}

function EditableShortcutPreview() {
  return <ShortcutRowPreview id="command-palette" />
}

function FixedShortcutPreview() {
  return <ShortcutRowPreview id="slash-menu-dismiss" />
}

function QuickAskPreview() {
  const [settings, setSettings] = useState(createDefaultCodevalancheDesktopQuickAskSettings)
  return <CodevalancheDesktopQuickAskSettingsCard settings={settings} disabled={false} onChange={setSettings} />
}

const pendingUsageStats: CodevalancheProfileStatsInput = {
  totalRuns: 0,
  totalTokens: null,
  activeDays: 0,
  currentStreakDays: 0,
  longestStreakDays: 0,
  firstActivityDate: null,
  lastActivityDate: null,
}

function ProfileStatStatesPreview() {
  const tiles = buildCodevalancheProfileTiles({ kind: "ready", stage: "core", stats: pendingUsageStats })
    .filter(tile => tile.id === "totalRuns" || tile.id === "totalTokens" || tile.id === "firstActivity")
  return <div className="grid gap-2 sm:grid-cols-3">
    {tiles.map(tile => <CodevalancheProfileStatTile key={tile.id} tile={tile} />)}
  </div>
}

const sampleActivity = Array.from({ length: 91 }, (_, index) => {
  const runs = index % 7 < 5 ? (index * 11) % 9 : 0
  return { date: new Date(Date.UTC(2026, 7, 3 + index)).toISOString().slice(0, 10), runs, tokens: runs * 350 + (runs > 0 ? (index % 3) * 130 : 0) }
})

function ProfileActivityPreview() {
  const model = buildCodevalancheProfileHeatmapModel({ kind: "ready", stage: "full", stats: pendingUsageStats, heatmap: sampleActivity })
  return <CodevalancheProfileActivityHeatmap model={model} onRetry={() => {}} />
}

type SettingsAppExample = {
  id: string
  title: () => string
  Preview: ComponentType
}

export const settingsAppExamples = {
  general: [
    { id: "language-clock", title: () => getCodevalancheLocalizationSnapshot().translator.t("settings.languageAndTime.title"), Preview: LanguageClockPreview },
    { id: "activity-module", title: () => settingsT("settings.activityInbox.title"), Preview: ActivityModulePreview },
    { id: "composer-prediction", title: () => settingsT("settings.prediction.label"), Preview: ComposerPredictionPreview },
    { id: "power-keep-awake", title: () => settingsT("power.section.title"), Preview: KeepAwakePreview },
  ],
  appearance: [
    { id: "appearance-mode", title: () => settingsT("settings.appearance.rows.mode.label"), Preview: AppearanceModePreview },
    { id: "appearance-font-size", title: () => settingsT("settings.appearance.rows.chatFontSize.label"), Preview: AppearanceFontSizePreview },
    { id: "companion", title: () => settingsT("settings.companion.title"), Preview: CompanionPreview },
  ],
  shortcuts: [
    { id: "shortcut-edit", title: () => settingsT("settings.shortcuts.commands.command-palette.label"), Preview: EditableShortcutPreview },
    { id: "shortcut-fixed", title: () => settingsT("settings.shortcuts.commands.slash-menu-dismiss.label"), Preview: FixedShortcutPreview },
    { id: "shortcut-quick-ask", title: () => settingsT("settings.quickAsk.title"), Preview: QuickAskPreview },
  ],
  profile: [
    { id: "profile-stat-states", title: () => settingsT("settings.profile.activityInsights"), Preview: ProfileStatStatesPreview },
    { id: "profile-activity", title: () => settingsT("settings.profile.activity"), Preview: ProfileActivityPreview },
  ],
} satisfies Partial<Record<"general" | "appearance" | "shortcuts" | "profile", readonly SettingsAppExample[]>>
