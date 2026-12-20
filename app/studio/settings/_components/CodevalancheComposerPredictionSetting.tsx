"use client"
import { useEffect, useState } from "react"
import { Switch } from "@/components/ui/switch"
import type { CodevalancheDesktopComposerSettings } from "@/lib/desktop/settings/notificationAndComposerSettings"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { CodevalancheSettingsRow } from "./CodevalancheSettingsRow"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export function CodevalancheComposerPredictionSetting(input: {
  settings: CodevalancheDesktopComposerSettings
  canSave: boolean
  isSaving: boolean
  onChange: (next: CodevalancheDesktopComposerSettings) => void
}) {
  const [installed, setInstalled] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/composer-prediction"), { cache: "no-store", signal: controller.signal })
      .then(async response => response.ok ? response.json() : null)
      .then(status => { if (!controller.signal.aborted) setInstalled(status?.installed === true) })
      .catch(() => undefined)
    return () => controller.abort()
  }, [])
  if (!installed || !input.canSave || input.isSaving) return null
  return <CodevalancheComposerPredictionRow checked={input.settings.nextMessageSuggestion !== false}
    onCheckedChange={nextMessageSuggestion => input.onChange({ ...input.settings, nextMessageSuggestion })} />
}

export function CodevalancheComposerPredictionRow(input: { checked: boolean; onCheckedChange: (checked: boolean) => void }) {
  return <CodevalancheSettingsRow title={settingsT("settings.prediction.label")} description={settingsT("settings.prediction.description")}>
    <Switch checked={input.checked}
      aria-label={settingsT("settings.prediction.label")}
      onCheckedChange={input.onCheckedChange} />
  </CodevalancheSettingsRow>
}
