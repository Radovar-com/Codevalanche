"use client"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Range } from "@/components/ui/range"
import { Switch } from "@/components/ui/switch"
import { normalizeCodevalancheNotificationSettings, type CodevalancheNotificationSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { previewDesktopSound, silenceDesktopSounds } from "@/lib/desktop/notifications/desktopSounds"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { CodevalancheSettingsRow } from "./CodevalancheSettingsRow"

const choices = [
  ["soundFinished", "settings.surface.soundFinished", "finished", "agentFinished"],
  ["soundDecision", "settings.surface.soundDecision", "decision", "approvalRequests"],
  ["soundBlocked", "settings.surface.soundBlocked", "blocked", "failures"],
  ["soundMission", "settings.surface.soundMission", "mission", "agentFinished"],
  ["soundLaunch", "settings.surface.soundLaunch", "launch", null],
] as const

export function NotificationSounds({ settings, disabled, patch }: {
  settings: CodevalancheNotificationSettings
  disabled: boolean
  patch: (update: Partial<CodevalancheNotificationSettings>) => void
}) {
  const values = normalizeCodevalancheNotificationSettings(settings)
  const saved = values.soundVolume ?? 60
  const [volume, setVolume] = useState(saved)
  useEffect(() => { setVolume(saved) }, [saved])
  useEffect(() => () => silenceDesktopSounds(), [])
  const save = (next: number) => {
    if (next !== saved && !disabled) patch({ soundVolume: next })
  }
  return <>
    <CodevalancheSettingsRow title={t("settings.surface.soundVolume")}>
      <div className="flex items-center gap-2">
        <Range min={0} max={100} step={5} value={volume} disabled={disabled}
          aria-label={t("settings.surface.soundVolume")}
          onChange={event => {
            const next = event.currentTarget.valueAsNumber
            setVolume(next)
            if (!next) silenceDesktopSounds()
          }}
          onPointerUp={event => save(event.currentTarget.valueAsNumber)}
          onKeyUp={event => save(event.currentTarget.valueAsNumber)}
          onBlur={event => save(event.currentTarget.valueAsNumber)} />
        <span className="w-12 text-end tabular-nums">{volume}%</span>
      </div>
    </CodevalancheSettingsRow>
    {values.soundFinished && <CodevalancheSettingsRow title={t("settings.surface.soundWatchedOnly")}>
      <Switch aria-label={t("settings.surface.soundWatchedOnly")} disabled={disabled}
        checked={values.soundWatchedOnly === true} onCheckedChange={soundWatchedOnly => patch({ soundWatchedOnly })} />
    </CodevalancheSettingsRow>}
    {choices.map(([key, label, sound, frequency]) => {
      const title = t(label)
      const rule = frequency && values[frequency]
      const description = rule === "never" ? t("settings.surface.never")
        : rule === "unfocused" ? t("settings.surface.onlyWhenUnfocused") : undefined
      return <CodevalancheSettingsRow key={key} title={title} description={description}>
        <div className="flex items-center gap-3">
          <Button type="button" variant="ghost" size="sm" disabled={disabled || volume === 0}
            aria-label={t("settings.surface.soundPreview") + " · " + title}
            onClick={() => previewDesktopSound(sound, volume)}>{t("settings.surface.soundPreview")}</Button>
          <Switch aria-label={title} checked={values[key] === true} disabled={disabled || rule === "never"}
            onCheckedChange={enabled => { if (!enabled) silenceDesktopSounds(); patch({ [key]: enabled }) }} />
        </div>
      </CodevalancheSettingsRow>
    })}
  </>
}
