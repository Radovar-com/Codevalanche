"use client"

/**
 * The ▾ beside the dictation microphone, and its menu (owner, approved
 * mock-up state 10, Nov 2026). Top to bottom:
 *
 *   Microphone for dictation   one row per real microphone, tick + "in use";
 *   and voice mode             both listen on it (owner, 9 Nov 2026: "make
 *                              it clear what the dropdown shows")
 *   ─────────
 *   Dictation language ›       the Settings > Voice language, changeable here
 *   ─────────
 *   Agent voice in voice mode  Natural · female / male, always drawn (owner,
 *                              9 Nov 2026: the list vanished); "Listen" only
 *                              while the natural voice is ready
 *
 * "Hold to record" left the menu (owner, 9 Nov 2026: unclear there); it lives
 * in Settings > Voice with a line saying what it does. The language list is
 * portalled like every other submenu in the app: inside the menu it was
 * clipped by the menu's own box and could not be used.
 *   More in Settings › Voice
 *
 * WHAT LEFT. "Talk hands-free" moved to the composer's send slot, and
 * "Dictate" is gone: the microphone itself dictates, and a second door to the
 * same thing only made the menu longer.
 *
 * It opens just ABOVE the microphone, from the microphone's start edge (owner,
 * 9 Nov 2026: "closer to the mic, covering the composer"), overlapping the
 * composer: the microphone sits at the bottom of the screen, where there is
 * never room below. The chevron turns while the menu is open (`cv-chevron`).
 */

/** The microphone button (32px) the chevron sits flush against: the menu lines up with it, not the chevron. */
const MICROPHONE_WIDTH_PX = 32

import { useState } from "react"
import { DictationWordsDialog } from "./DictationWordsDialog"
import { Check, ChevronDown, Play, StopPlayback, Languages, BookText, Settings } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuActionRow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemAction,
  DropdownMenuItemIndicator,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SimpleTooltip } from "@/components/ui/tooltip"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheComposerAgentVoiceId, CodevalancheComposerVoiceMenuState } from "./useCodevalancheComposerVoiceMenuState.ts"

/** Value of the single row shown before microphone permission (no labels yet). */
export const CODEVALANCHE_VOICE_MENU_DEFAULT_MICROPHONE = "default"

const AGENT_VOICES = [
  { id: "local:F1", labelKey: "studio.voice.menu.naturalFemale", testId: "composer-voice-menu-voice-female" },
  { id: "local:M1", labelKey: "studio.voice.menu.naturalMale", testId: "composer-voice-menu-voice-male" },
] as const satisfies readonly { readonly id: CodevalancheComposerAgentVoiceId; readonly labelKey: string; readonly testId: string }[]

const SELECTED_VOICE_ROW_CLASS = "data-[state=checked]:bg-[var(--cv-surface-hover)]"

function Tick() {
  return (
    <span className="flex size-[var(--cv-icon)] shrink-0 items-center justify-center" aria-hidden="true">
      <DropdownMenuItemIndicator><Check className="size-[var(--cv-icon)]" /></DropdownMenuItemIndicator>
    </span>
  )
}

export function CodevalancheComposerVoiceMenu(input: {
  readonly words?: import("./dictationWords").DictionaryScope
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly state: CodevalancheComposerVoiceMenuState
  readonly onOpenVoiceSettings: () => void
}) {
  "use memo"
  // The hook, not translateCodevalancheStudio: a compiled component redraws only for values it can see change.
  const { t } = useCodevalancheStudioLocalization()
  const [editing, setEditing] = useState<string | null>(null)
  const key = input.words?.project ?? input.words?.all
  const { state } = input
  const microphones = state.microphones
  const realMicrophones = microphones?.labelsAvailable ? microphones.devices : []
  const activeMicrophone = realMicrophones.length > 0 ? state.activeMicrophoneId : CODEVALANCHE_VOICE_MENU_DEFAULT_MICROPHONE
  const inUse = <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.voice.menu.inUse")}</span>

  return (
    <><DropdownMenu open={input.open} onOpenChange={input.onOpenChange}>
      <SimpleTooltip label={t("studio.voice.menu.open")} side="top" variant="surface" suppressed={input.open}>
        <DropdownMenuTrigger asChild>
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="composer-voice-menu"
            aria-label={t("studio.voice.menu.open")}
            className={[
              "-ml-1 inline-flex h-[var(--cv-control-md)] w-5 shrink-0 items-center justify-center rounded-md border border-transparent transition-colors",
              "bg-transparent text-[var(--codevalanche-neutral-600)] ui-hover-surface aria-expanded:text-[var(--cv-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]",
            ].join(" ")}
          >
            {/* Its own data-state: the tooltip writes its state onto the button too. */}
            <span className="inline-flex" data-state={input.open ? "open" : "closed"} data-testid="composer-voice-menu-chevron">
              <ChevronDown className="cv-chevron size-[var(--cv-icon)]" aria-hidden />
            </span>
          </Button>
        </DropdownMenuTrigger>
      </SimpleTooltip>
      <DropdownMenuContent presentation="compact" side="top" align="start" alignOffset={-MICROPHONE_WIDTH_PX} sideOffset={6} collisionPadding={12}
        className="w-[min(calc(var(--cv-u)*256),calc(100vw-var(--cv-space-8)))]" data-testid="composer-voice-menu-content">
        <DropdownMenuLabel>{t("studio.voice.menu.microphoneSection")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={activeMicrophone ?? undefined}
          onValueChange={(deviceId) => { if (deviceId !== CODEVALANCHE_VOICE_MENU_DEFAULT_MICROPHONE || realMicrophones.length > 0) state.chooseMicrophone(deviceId) }}
        >
          {realMicrophones.length > 0 ? realMicrophones.map((device) => (
            <DropdownMenuRadioItem key={device.deviceId} value={device.deviceId} indicator="custom"
              data-testid="composer-voice-menu-microphone" data-active={device.deviceId === activeMicrophone ? "true" : undefined}
              className={SELECTED_VOICE_ROW_CLASS}>
              <span className="min-w-0 flex-1 truncate" title={device.label}>{device.label}</span>
              {device.deviceId === activeMicrophone ? inUse : null}
              <Tick />
            </DropdownMenuRadioItem>
          )) : (
            <DropdownMenuRadioItem value={CODEVALANCHE_VOICE_MENU_DEFAULT_MICROPHONE} indicator="custom"
              data-testid="composer-voice-menu-microphone" data-active="true" className={SELECTED_VOICE_ROW_CLASS}>
              <span className="min-w-0 flex-1 truncate">{t("studio.voice.menu.defaultMicrophone")}</span>
              {inUse}
              <Tick />
            </DropdownMenuRadioItem>
          )}
        </DropdownMenuRadioGroup>

        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="composer-voice-menu-language">
            <Languages className="size-[var(--cv-icon)]" />
            <span className="min-w-0 flex-1 truncate">{t("studio.voice.menu.dictationLanguage")}</span>
            <span className="max-w-[45%] truncate text-platform-caption text-[var(--cv-fg-muted)]" title={state.dictationLanguage.label} data-testid="composer-voice-menu-language-value">{state.dictationLanguage.label}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
          <DropdownMenuSubContent className="max-h-[min(224px,var(--radix-dropdown-menu-content-available-height))] w-[min(calc(var(--cv-u)*200),calc(100vw-var(--cv-space-8)))] overflow-y-auto"
            data-testid="composer-voice-menu-language-list">
            <DropdownMenuRadioGroup value={state.dictationLanguage.value} onValueChange={state.chooseDictationLanguage}>
              {state.dictationLanguage.options.map((option) => (
                <DropdownMenuRadioItem key={option.value} value={option.value} indicator="custom"
                  data-testid="composer-voice-menu-language-option" data-value={option.value} className={SELECTED_VOICE_ROW_CLASS}>
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  <Tick />
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>

        <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("studio.voice.menu.agentVoiceSection")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={state.agentVoice ?? ""}
              onValueChange={(value) => { if (value === "local:F1" || value === "local:M1") state.chooseAgentVoice(value) }}
            >
              {AGENT_VOICES.map((voice) => {
                const label = t(voice.labelKey)
                const playing = state.playingSample === voice.id
                return (
                  <DropdownMenuActionRow key={voice.id} action={state.canPlaySample && state.naturalVoiceReady ? (
                    <DropdownMenuItemAction
                      data-testid={`${voice.testId}-listen`}
                      aria-label={playing ? t("studio.voice.menu.stopSample") : t("studio.voice.menu.listenTo", { voice: label })}
                      onSelect={() => state.toggleSample(voice.id)}
                    >
                      {playing ? <StopPlayback aria-hidden="true" /> : <Play aria-hidden="true" />}
                      <span>{playing ? t("studio.voice.menu.stopSample") : t("studio.remaining.voiceMode.ui.listen")}</span>
                    </DropdownMenuItemAction>
                  ) : null}>
                    <DropdownMenuRadioItem value={voice.id} indicator="custom" data-testid={voice.testId}
                      data-active={state.agentVoice === voice.id ? "true" : undefined} className={SELECTED_VOICE_ROW_CLASS}>
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      <Tick />
                    </DropdownMenuRadioItem>
                  </DropdownMenuActionRow>
                )
              })}
            </DropdownMenuRadioGroup>
        </>

        <DropdownMenuSeparator />
        {key ? <DropdownMenuItem data-testid="dictation-dictionary" onSelect={() => setEditing(key)}>
          <BookText className="size-[var(--cv-icon)]" />
          {t("studio.dictationWords.title")}
        </DropdownMenuItem> : null}
        <DropdownMenuItem data-testid="composer-voice-menu-settings" onSelect={input.onOpenVoiceSettings}
          className="text-xs text-[var(--cv-fg-muted)]">
          <Settings className="size-[var(--cv-icon)]" />
          {t("studio.voice.menu.moreInSettings")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {input.words && editing === key ? <DictationWordsDialog key={key} scope={input.words} close={() => setEditing(null)}/> : null}</>
  )
}
