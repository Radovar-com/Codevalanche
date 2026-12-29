"use client"

/**
 * The ▾ beside the dictation microphone, and its menu (owner, approved
 * mock-up state 10, Nov 2026). Top to bottom:
 *
 *   Microphone for dictation   one row per real microphone, tick + "in use";
 *   and voice mode             both listen on it (owner, 9 Nov 2026: "make
 *                              it clear what the dropdown shows")
 *   ─────────
 *   Dictation language         expands above the button, without a flyout
 *   Dictation dictionary       when words can be edited in this scope
 *   ─────────
 *   Agent voice in voice mode  Natural · female / male, always drawn (owner,
 *                              9 Nov 2026: the list vanished); "Listen" only
 *                              while the natural voice is ready
 *
 * "Hold to record" left the menu (owner, 9 Nov 2026: unclear there); it lives
 * in Settings > Voice with a line saying what it does. The language list expands in the same column so it
 * stays available when neither side has room for a flyout.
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

import { useId, useLayoutEffect, useRef, useState } from "react"
import { DictationWordsDialog } from "./DictationWordsDialog"
import { Check, ChevronDown, Play, StopPlayback, Languages, MicOff, BookText, Settings } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuActionRow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemAction,
  DropdownMenuItemIndicator,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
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
  readonly standalone?: boolean
  readonly unavailableReason?: string | null
  readonly hintGap?: number
  readonly positionHint?: (event: { currentTarget: HTMLElement }) => void
  readonly listening?: boolean
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly state: CodevalancheComposerVoiceMenuState
  readonly onOpenVoiceSettings: () => void
}) {
  "use memo"
  // The hook, not translateCodevalancheStudio: a compiled component redraws only for values it can see change.
  const { t } = useCodevalancheStudioLocalization()
  const listId = useId()
  // The language list and the dictionary never show together.
  const [section, setSection] = useState<"languages" | { dictionary: string } | null>(null)
  const languages = section === "languages"
  const editing = section !== null && section !== "languages" ? section.dictionary : null
  const closeLanguages = () => setSection(shown => shown === "languages" ? null : shown)
  const languageButton = useRef<HTMLDivElement>(null)
  const fromKeyboard = useRef(false)
  useLayoutEffect(() => {
    if (!languages) return
    const list = languageButton.current?.ownerDocument.getElementById(listId)
    const option = list?.querySelector<HTMLElement>('[aria-checked="true"]') ??
      list?.querySelector<HTMLElement>('[role="menuitemradio"]')
    if (fromKeyboard.current) option?.focus({ preventScroll: true })
    if (list && option) {
      const row = option.getBoundingClientRect()
      const box = list.getBoundingClientRect()
      if (row.bottom > box.bottom || row.top < box.top) list.scrollTop += row.top - box.top - (box.height - row.height) / 2
    }
  }, [languages, listId])
  const collapse = () => {
    closeLanguages()
    languageButton.current?.focus({ preventScroll: true })
  }
  const key = input.words?.project ?? input.words?.all
  const { state } = input
  const microphones = state.microphones
  const realMicrophones = microphones?.labelsAvailable ? microphones.devices : []
  const activeMicrophone = realMicrophones.length > 0 ? state.activeMicrophoneId : CODEVALANCHE_VOICE_MENU_DEFAULT_MICROPHONE
  const unavailable = input.standalone ? input.unavailableReason : null
  const inUse = input.listening && !input.standalone && <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.voice.menu.inUse")}</span>

  return (
    <><DropdownMenu open={input.open} onOpenChange={open => { if (!open) closeLanguages(); input.onOpenChange(open) }}>
      <SimpleTooltip label={unavailable || t("studio.voice.menu.open")} side="top" sideOffset={input.hintGap ?? 6} variant="surface" suppressed={input.open || editing !== null}>
        <DropdownMenuTrigger asChild>
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="composer-voice-menu"
            aria-label={t("studio.voice.menu.open")}
            aria-description={unavailable || undefined}
            onPointerEnter={input.positionHint}
            onFocus={input.positionHint}
            className={[
              input.standalone ? "gap-1 w-[calc(var(--cv-control-md)+var(--cv-space-4))]" : "-ms-1 w-5",
              "inline-flex h-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-md border border-transparent transition-colors",
              "bg-transparent text-[var(--codevalanche-neutral-600)] ui-hover-surface aria-expanded:text-[var(--cv-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]",
            ].join(" ")}
          >
            {input.standalone ? <MicOff className="size-[var(--cv-icon)]" aria-hidden /> : null}
            {/* Its own data-state: the tooltip writes its state onto the button too. */}
            <span className="inline-flex" data-state={input.open ? "open" : "closed"} data-testid="composer-voice-menu-chevron">
              <ChevronDown className="cv-chevron size-[var(--cv-icon)]" aria-hidden />
            </span>
          </Button>
        </DropdownMenuTrigger>
      </SimpleTooltip>
      <DropdownMenuContent presentation="compact" side="top" align="start" alignOffset={input.standalone ? 0 : -MICROPHONE_WIDTH_PX} sideOffset={6} collisionPadding={12}
        onEscapeKeyDown={event => { if (languages) { event.preventDefault(); collapse() } }}
        className="cv-voice-menu w-[var(--cv-size-voice-menu-w)] overflow-y-auto" data-testid="composer-voice-menu-content">
        <DropdownMenuLabel className="normal-case tracking-normal text-[var(--cv-fg-muted)]">{t("studio.voice.menu.microphoneSection")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={activeMicrophone ?? undefined}
          onValueChange={(deviceId) => { if (deviceId !== CODEVALANCHE_VOICE_MENU_DEFAULT_MICROPHONE || realMicrophones.length > 0) state.chooseMicrophone(deviceId) }}
        >
          {realMicrophones.length > 0 ? realMicrophones.map((device) => (
            <DropdownMenuRadioItem key={device.deviceId} value={device.deviceId} indicator="custom"
              data-testid="composer-voice-menu-microphone" data-active={device.deviceId === activeMicrophone ? "true" : undefined}
              className={SELECTED_VOICE_ROW_CLASS}>
              <Tick />
              <span className="min-w-0 flex-1 whitespace-normal text-balance [overflow-wrap:anywhere]" dir="auto" title={device.label}>{device.label}</span>
              {device.deviceId === activeMicrophone ? inUse : null}
            </DropdownMenuRadioItem>
          )) : (
            <DropdownMenuRadioItem value={CODEVALANCHE_VOICE_MENU_DEFAULT_MICROPHONE} indicator="custom"
              data-testid="composer-voice-menu-microphone" data-active="true" className={SELECTED_VOICE_ROW_CLASS}>
              <Tick />
              <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">{t("studio.voice.menu.defaultMicrophone")}</span>
              {inUse}
            </DropdownMenuRadioItem>
          )}
        </DropdownMenuRadioGroup>

        <DropdownMenuSeparator />
        {languages ? (
          <DropdownMenuRadioGroup id={listId} value={state.dictationLanguage.value} onValueChange={state.chooseDictationLanguage}
            aria-label={t("studio.voice.menu.dictationLanguage")}
            data-testid="composer-voice-menu-language-list"
            className="cv-voice-languages ms-3 max-h-[var(--cv-size-voice-languages-max-h)] overflow-y-auto [scrollbar-width:thin] overscroll-contain border-s border-[var(--cv-border-subtle)] ps-1"
            onKeyDown={event => {
              if (event.key === (getComputedStyle(event.currentTarget).direction === "rtl" ? "ArrowRight" : "ArrowLeft")) {
                event.preventDefault()
                collapse()
              }
            }}>
            {state.dictationLanguage.options.map(option => (
              <DropdownMenuRadioItem key={option.value} value={option.value} indicator="custom"
                data-testid="composer-voice-menu-language-option" data-value={option.value} className={SELECTED_VOICE_ROW_CLASS}>
                <Tick />
                <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">{option.label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        ) : null}

        <DropdownMenuItem
          ref={languageButton}
          data-testid="composer-voice-menu-language"
          aria-expanded={languages}
          aria-controls={languages ? listId : undefined}
          onPointerDown={() => { fromKeyboard.current = false }}
          // Expanding above the trigger briefly moves the menu surface. Keep
          // this row focused until the pointer actually enters another row.
          onPointerLeave={event => event.preventDefault()}
          onSelect={event => { event.preventDefault(); setSection(languages ? null : "languages") }}
          onKeyDown={event => {
            fromKeyboard.current = true
            const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
            if (event.key === (rtl ? "ArrowLeft" : "ArrowRight")) {
              event.preventDefault()
              setSection("languages")
            } else if (languages && event.key === (rtl ? "ArrowRight" : "ArrowLeft")) {
              event.preventDefault()
              collapse()
            }
          }}
        >
          <Languages className="size-[var(--cv-icon)]" />
          <span className="min-w-0 flex-1 whitespace-normal">{t("studio.voice.menu.dictationLanguage")}</span>
          <span className="max-w-[45%] whitespace-normal [overflow-wrap:anywhere] text-platform-caption text-[var(--cv-fg-muted)]"
            data-testid="composer-voice-menu-language-value">{state.dictationLanguage.label}</span>
          <ChevronDown className={languages ? undefined : "rotate-180"} aria-hidden />
        </DropdownMenuItem>
        {key ? <DropdownMenuItem data-testid="dictation-dictionary" onSelect={() => setSection({ dictionary: key })}>
          <BookText className="size-[var(--cv-icon)]" />
          {t("studio.dictationWords.title")}
        </DropdownMenuItem> : null}
        <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="normal-case tracking-normal text-[var(--cv-fg-muted)]">{t("studio.voice.menu.agentVoiceSection")}</DropdownMenuLabel>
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
                      className="min-w-[var(--cv-size-voice-sample-min-w)] justify-center border border-[var(--cv-border-subtle)]"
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
                      <Tick />
                      <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">{label}</span>
                    </DropdownMenuRadioItem>
                  </DropdownMenuActionRow>
                )
              })}
            </DropdownMenuRadioGroup>
        </>

        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="composer-voice-menu-settings" onSelect={input.onOpenVoiceSettings}>
          <Settings className="size-[var(--cv-icon)]" />
          <span className="min-w-0">
            {t("studio.voice.menu.moreInSettings")}
            {unavailable && <span className="block whitespace-normal text-platform-caption text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]">{unavailable}</span>}
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {input.words && editing === key ? <DictationWordsDialog key={key} scope={input.words} close={() => setSection(null)}/> : null}</>
  )
}
