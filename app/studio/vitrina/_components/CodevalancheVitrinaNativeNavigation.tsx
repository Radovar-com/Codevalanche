"use client"

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaComposerCopy } from "@/lib/localization/codevalancheVitrinaCoverageCopy"
import { DEFAULT_CODEVALANCHE_THEME_STATE, resolveCodevalancheThemeVariant } from "@/lib/ui/theme-state"
import { CodevalancheStudioComposerReferenceMenu } from "../../_components/CodevalancheStudioChatComposerAttachments"
import { CodevalancheStudioCommandPalette } from "../../_components/CodevalancheStudioCommandPalette"
import { CodevalancheStudioPromptTimeline } from "../../_components/CodevalancheStudioPromptTimeline"
import { CodevalancheStudioSlashCommandMenu } from "../../_components/CodevalancheStudioSlashCommandMenu"
import type { CodevalancheStudioChatPendingAttachment } from "../../_components/codevalancheStudioChatPanelShared"
import { listCodevalancheStudioCommandPaletteItems, type CodevalancheStudioCommandPaletteAction } from "../../_components/codevalancheStudioCommandPaletteModel"
import { replaceStudioComposerTriggerToken, resolveStudioComposerReferenceTriggerAt, type StudioComposerReferenceTrigger } from "../../_components/codevalancheStudioComposerTriggerModel"
import type { CodevalancheStudioPromptTimelineItem } from "../../_components/codevalancheStudioPromptTimelineModel"
import {
  detectCodevalancheStudioSlashCommandTrigger,
  filterCodevalancheStudioSlashCommands,
  moveCodevalancheStudioSlashCommandSelection,
  normalizeCodevalancheStudioHarnessSlashCommands,
  replaceCodevalancheStudioSlashCommandToken,
  type CodevalancheStudioHarnessSlashCommand,
  type CodevalancheStudioSlashCommandTrigger,
} from "../../_components/codevalancheStudioSlashCommands"
import { buildScopedTranscriptAnchorId } from "../../_components/transcript/markerResolution"
import { PREVIEW_INITIAL_ATTACHMENTS } from "./codevalancheComposerGalleryFixtures"

function NavigationExample({ id, component, title, children }: { id: string; component: string; title: string; children: ReactNode }) {
  return (
    <Card id={id} data-vitrina-example={component} className="grid content-start gap-3">
      <h3 data-vitrina-example-title className="text-platform-label font-semibold">{title}</h3>
      {children}
    </Card>
  )
}

const SAMPLE_ATTACHMENT = PREVIEW_INITIAL_ATTACHMENTS[0]!
const SAMPLE_UPLOADING_ATTACHMENT = { ...PREVIEW_INITIAL_ATTACHMENTS[1]!, status: "uploading" as const }

export function CodevalancheVitrinaAttachmentChoice() {
  const { t } = useCodevalancheStudioLocalization()
  const editor = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState("")
  const [attached, setAttached] = useState(true)
  const [trigger, setTrigger] = useState<StudioComposerReferenceTrigger | null>(null)

  function open() {
    setDraft("@")
    setTrigger("@")
    editor.current?.focus()
  }

  function pick(file: CodevalancheStudioChatPendingAttachment) {
    if (!trigger || !editor.current) return
    const next = replaceStudioComposerTriggerToken({
      text: draft, caret: editor.current.selectionStart ?? draft.length, trigger, replacement: trigger + file.fileName,
    })
    setTrigger(null)
    if (!next) return
    setDraft(next.text)
    requestAnimationFrame(() => {
      editor.current?.focus()
      editor.current?.setSelectionRange(next.caret, next.caret)
    })
  }

  return (
    <NavigationExample id="native-20" component="CodevalancheStudioComposerReferenceMenu" title={t("studio.core.composerReferences")}>
      <div className={trigger ? "relative mt-24 grid gap-2" : "relative grid gap-2"}>
        <Input
          ref={editor}
          aria-label={t("studio.remaining.draft")}
          value={draft}
          onChange={event => {
            setDraft(event.currentTarget.value)
            setTrigger(resolveStudioComposerReferenceTriggerAt(event.currentTarget.value, event.currentTarget.selectionStart ?? event.currentTarget.value.length))
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.key !== "Escape" || !trigger) return
            event.preventDefault()
            setTrigger(null)
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" type="button" onClick={open}>{t("studio.core.composerReferences")}</Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => setAttached(!attached)}>
            {t(attached ? "studio.core.removeAttachment" : "studio.core.attachFiles")}
          </Button>
        </div>
        {trigger ? (
          <CodevalancheStudioComposerReferenceMenu
            trigger={trigger}
            attachments={attached ? [SAMPLE_ATTACHMENT, SAMPLE_UPLOADING_ATTACHMENT] : []}
            onPick={pick}
            onDismiss={() => setTrigger(null)}
          />
        ) : null}
      </div>
    </NavigationExample>
  )
}

export function CodevalancheVitrinaPromptTimeline() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const scroll = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false)
  const surfaceId = "vitrina-transcript-native-30"
  const { sampleDraft, sampleDictation } = vitrinaComposerCopy(translator.locale)
  const samples = [sampleDraft, t("studio.slash.local.diff"), sampleDictation, t("studio.slash.local.compact")]
  const number = new Intl.NumberFormat(translator.locale)
  const turns: CodevalancheStudioPromptTimelineItem[] = Array.from({ length: long ? 22 : 4 }, (_, index) => {
    const text = samples[index % samples.length]!
    const preview = long ? number.format(index + 1) + ". " + text : text
    return {
      id: "vitrina-prompt-" + index, role: index % 2 === 0 ? "user" : "assistant",
      roleOrdinal: Math.floor(index / 2), title: preview, preview, createdAt: "2026-11-26T12:00:00Z",
    }
  })
  return (
    <NavigationExample id="native-30" component="CodevalancheStudioPromptTimeline" title={t("studio.promptTimeline.label")}>
      <div className="relative">
        <div ref={scroll} data-testid="vitrina-timeline-scroll" className="h-60 overflow-auto rounded-lg border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]">
          <div className="ml-14 mr-3">
            {turns.map(turn => (
              <article key={turn.id} id={buildScopedTranscriptAnchorId(surfaceId, turn.id)} className="min-h-28 py-3">
                <p className={turn.role === "user" ? "ms-auto w-fit rounded-xl bg-[var(--cv-surface)] px-3 py-2 text-platform-sm" : "py-2 text-platform-sm"}>{turn.preview}</p>
              </article>
            ))}
          </div>
        </div>
        <CodevalancheStudioPromptTimeline prompts={turns} scrollContainerRef={scroll} surfaceId={surfaceId} />
      </div>
      <Button size="sm" variant="outline" type="button" className="justify-self-start" onClick={() => setLong(current => !current)}>
        {long ? t("studio.core.showLess") : t("studio.boards.showAll")}
      </Button>
    </NavigationExample>
  )
}

const DECLARED_COMMANDS = [
  { name: "review" },
  { name: "compact", provenance: "codevalanche-local" },
  { name: "terminal", delivery: { kind: "unsupported", reason: "native-tui-only" } },
] as const

export function CodevalancheVitrinaSlashOption() {
  const { t } = useCodevalancheStudioLocalization()
  const menuId = useId() + "-vitrina-native-slash"
  const editor = useRef<HTMLInputElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [value, setValue] = useState("")
  const [trigger, setTrigger] = useState<CodevalancheStudioSlashCommandTrigger | null>(null)
  const [active, setActive] = useState(0)
  const commands = normalizeCodevalancheStudioHarnessSlashCommands(DECLARED_COMMANDS, { translate: t })
  const options = trigger ? filterCodevalancheStudioSlashCommands(trigger.query, commands) : []
  const activeCommand = options[active]

  function open() {
    setValue("/")
    setTrigger({ start: 0, end: 1, query: "" })
    setActive(0)
    editor.current?.focus()
  }

  function choose(command: CodevalancheStudioHarnessSlashCommand) {
    if (!trigger || command.disabledReason) return
    const next = replaceCodevalancheStudioSlashCommandToken(value, trigger, command.insertText)
    setValue(next.value)
    setTrigger(null)
    requestAnimationFrame(() => {
      editor.current?.focus()
      editor.current?.setSelectionRange(next.cursor, next.cursor)
    })
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!trigger || event.nativeEvent.isComposing || event.defaultPrevented) return
    if (event.key === "Escape") {
      event.preventDefault()
      setTrigger(null)
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      setActive(moveCodevalancheStudioSlashCommandSelection(active, options.length, event.key === "ArrowDown" ? 1 : -1))
    } else if (event.key === "Enter" && activeCommand && !activeCommand.disabledReason) {
      event.preventDefault()
      choose(activeCommand)
    }
  }

  return (
    <NavigationExample id="native-31" component="CodevalancheStudioSlashCommandMenu" title={t("studio.core.slashCommands")}>
      <div className={trigger ? "relative mt-56 grid gap-2" : "relative grid gap-2"}>
        <Input
          ref={editor}
          role="combobox"
          aria-label={t("studio.core.slashCommands")}
          aria-controls={trigger ? menuId : undefined}
          aria-expanded={trigger !== null}
          aria-autocomplete="list"
          aria-activedescendant={activeCommand ? menuId + "-" + activeCommand.id : undefined}
          value={value}
          onChange={event => {
            setValue(event.currentTarget.value)
            setTrigger(detectCodevalancheStudioSlashCommandTrigger(event.currentTarget))
            setActive(0)
          }}
          onKeyDown={handleKeyDown}
        />
        <Button size="sm" variant="outline" type="button" className="justify-self-start" onClick={open}>{t("studio.core.slashCommands")}</Button>
        {trigger ? (
          <CodevalancheStudioSlashCommandMenu
            id={menuId} menuRef={menu} commands={options} activeIndex={active} harnessLabel="Codex"
            onActiveIndexChange={setActive} onSelectCommand={choose} onDismiss={() => setTrigger(null)}
          />
        ) : null}
      </div>
    </NavigationExample>
  )
}

const UNAVAILABLE_PALETTE_ACTIONS = new Set(["previous-chat", "next-chat"])

export function CodevalancheVitrinaCommandPalette() {
  const { t } = useCodevalancheStudioLocalization()
  const opener = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [appearance, setAppearance] = useState(DEFAULT_CODEVALANCHE_THEME_STATE)
  const [lastAction, setLastAction] = useState<CodevalancheStudioCommandPaletteAction | null>(null)
  const actionLabel = lastAction
    ? listCodevalancheStudioCommandPaletteItems("other", undefined, t).find(item => item.id === lastAction)?.title
    : null

  return (
    <NavigationExample id="native-33" component="CodevalancheStudioCommandPalette" title={t("studio.controls.palette.title")}>
      <Button ref={opener} size="sm" variant="outline" type="button" className="justify-self-start" onClick={() => setOpen(true)}>
        {t("studio.controls.palette.title")}
      </Button>
      {actionLabel ? <output role="status" className="text-platform-sm text-[var(--cv-fg-secondary)]">{actionLabel}</output> : null}
      <CodevalancheStudioCommandPalette
        open={open} onOpenChange={setOpen} returnFocusRef={opener} onSelectAction={setLastAction}
        hiddenActions={UNAVAILABLE_PALETTE_ACTIONS}
        extraItems={[
          {
            id: "vitrina:artifacts",
            title: t("studio.panes.artifacts"),
            description: t("studio.controls.palette.toggleSidePanelDescription"),
            group: t("studio.controls.palette.groupWorkspace"),
            keywords: ["artifacts", "outputs", "files"],
            onSelect: () => setLastAction("toggle-side-panel"),
          },
          {
            id: "vitrina:changes",
            title: t("studio.panes.changes"),
            description: t("studio.remaining.changedFiles"),
            group: t("studio.controls.palette.groupWorkspace"),
            keywords: ["changes", "git", "diff"],
            onSelect: () => setLastAction("toggle-file-tree"),
          },
        ]}
        previewAppearance={{
          state: appearance, variant: resolveCodevalancheThemeVariant(appearance.preference, false), updateState: setAppearance,
        }}
      />
    </NavigationExample>
  )
}
