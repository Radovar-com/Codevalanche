"use client"
import { useEffect, useState } from "react"
import { Switch } from "@/components/ui/switch"
import type { CodevalancheDesktopComposerSettings } from "@/lib/desktop/settings/notificationAndComposerSettings"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { CodevalancheSettingsRow } from "./CodevalancheSettingsRow"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { composerRoute, readComposerAvailability } from "../../../../lib/generated/contracts/workspace-routes/composer-prediction.ts"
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
    void readComposerAvailability(requestCodevalancheRoute(codevalancheRoutePath(composerRoute.path), {
      method: composerRoute.get, cache: composerRoute.cache, signal: controller.signal,
    })).then(status => {
        if (!controller.signal.aborted) setInstalled(status.kind === "ok" && status.value.installed)
      })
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
