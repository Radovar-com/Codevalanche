"use client"

import { Kbd } from "@/components/ui/kbd"
import { EmptyState, InlineError } from "@/components/ui/screen-states"

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useEffect, useMemo, useRef, useState } from "react"
import { shortcutMessages } from "@/lib/localization/codevalancheShortcutMessages"
import { shortcutPaletteSearchTerms } from "../../_components/codevalancheStudioCommandPaletteModel"
import { RotateCcw, Trash2, Warning } from "@/components/ui/icons"

import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { Button } from "@/components/ui/button"
import { normalizeCodevalancheDesktopQuickAskSettings, type CodevalancheDesktopQuickAskSettings } from "@/lib/desktop/codevalancheDesktopQuickAsk"
import { CodevalancheDesktopQuickAskSettingsCard } from "./CodevalancheDesktopQuickAskSettingsCard"
import { SearchField } from "@/components/ui/search-field"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { STATUS_TONE_BG_TEXT } from "@/lib/ui/status-tone-styles"
import {
  clearCodevalancheKeymapBinding,
  setCodevalancheKeymapBinding,
  useCodevalancheKeymap,
} from "@/lib/ui/codevalancheKeymapRuntime.ts"
import {
  CODEVALANCHE_KEYBOARD_CONTEXTS,
  applyCodevalancheKeyboardKeymapToRows,
  findCodevalancheKeyboardBindingConflicts,
  formatCodevalancheKeyboardConditionText,
  isCodevalancheKeyboardRowRebindable,
  listCodevalancheKeyboardRowConflicts,
  parseCodevalancheKeyboardConditionText,
  resolveCodevalancheKeyboardShortcutRow,
  type CodevalancheKeyboardCondition,
  type CodevalancheKeyboardConflict,
  type CodevalancheKeyboardContextId,
  type CodevalancheKeyboardKeymap,
} from "@/lib/ui/keyboard-keymap.ts"
import {
  CODEVALANCHE_KEYBOARD_SHORTCUT_GROUP_TITLES,
  filterCodevalancheKeyboardShortcuts,
  formatCodevalancheKeyboardChordId,
  formatCodevalancheKeyboardShortcutChords,
  listCodevalancheKeyboardChordRivals,
  listCodevalancheKeyboardShortcutGroups,
  listCodevalancheKeyboardShortcuts,
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardChord,
  type CodevalancheKeyboardPlatform,
  type CodevalancheKeyboardShortcutGroupId,
  type CodevalancheKeyboardShortcutRow,
} from "@/lib/ui/keyboard-shortcuts.ts"
import { listCodevalancheOfferedKeyboardShortcuts } from "@/lib/ui/codevalancheStudioSecondWindow"
// Lot F — F3 (D-2): developer tools are listed only where the build has them.
import {
  listCodevalancheKeyboardShortcutsForDeveloperTools,
  readCodevalancheDesktopDeveloperToolsAvailable,
  terminalOwnsShortcut,
} from "@/lib/ui/keyboard-desktop-menu"
import { CodevalancheKeyboardShortcutRecorder } from "./CodevalancheKeyboardShortcutRecorder"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { asCodevalancheSettingsTranslationKey as settingsKey, type CodevalancheSettingsLocaleKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"

/**
 * The keyboard-shortcuts settings screen.
 *
 * THIS PANEL DECIDES NOTHING. Every label, every description and every rendered
 * chord comes from `lib/ui/keyboard-shortcuts.ts`; every rule about what may be
 * recorded, what collides with what, and which surface a condition names comes
 * from `lib/ui/keyboard-keymap.ts`. A chord spelled out here would be a chord
 * no test can pin to a handler, and it would go on being displayed long after
 * the handler that implemented it changed.
 *
 * WHAT EDITING MEANS HERE. A saved binding is written to the keymap the running
 * app reads: Studio rows are matched through `matchCodevalancheKeyboardCommand`, and
 * the desktop host confirms the saved keymap before handlers start using it.
 * Fixed rows explain why there is no edit control.
 *
 * CONFLICTS WARN, THEY DO NOT REFUSE. Two commands may legitimately share a
 * chord when their conditions cannot both hold, and a user who has read the
 * warning is allowed to overlap two that can. What is refused is a chord the
 * app could not honour at all, including a terminal-only key the shell owns.
 */

const PANEL_CARD_CLASS = SETTINGS_CARD_CLASS

type ShortcutDraft = {
  readonly rowId: string
  readonly chord: CodevalancheKeyboardChord | null
  readonly conditionText: string
  readonly error: string | null
}

/**
 * `quickAsk` (W6-TRAY): the desktop app's system-wide Quick Ask shortcut,
 * shown under the heading. It is not a row of this keymap: the desktop shell
 * registers it and it is saved in the desktop settings file. Absent where
 * there is no desktop shell.
 */
export function CodevalancheKeyboardShortcutsPanel(input: {
  readonly quickAsk?: {
    readonly settings: unknown
    readonly disabled: boolean
    readonly heldByOtherApp?: boolean
    readonly onChange: (next: CodevalancheDesktopQuickAskSettings) => void
  }
} = {}) {
  const search = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")
  const [saveFailed, setSaveFailed] = useState(false)
  const [platform, setPlatform] = useState<CodevalancheKeyboardPlatform>("other")
  const [draft, setDraft] = useState<ShortcutDraft | null>(null)
  const keymap = useCodevalancheKeymap()

  /**
   * The server has no `navigator`. A first render that guessed the platform
   * would produce markup the client then contradicts, which React reports as a
   * hydration mismatch and repairs by throwing the server tree away. So render
   * the non-Apple labels, then correct once the platform is observable.
   */
  useEffect(() => {
    setPlatform(resolveCodevalancheKeyboardPlatform(typeof navigator === "undefined" ? null : navigator))
  }, [])

  // Lot F — F3 (D-2): a release build of the shell has no developer tools, so
  // "Toggle developer tools" is not offered there. Read after mount, like the
  // platform above: the server has no bridge to ask.
  const [desktopAvailable, setDesktopAvailable] = useState(false)
  const [developerToolsAvailable, setDeveloperToolsAvailable] = useState(false)
  useEffect(() => {
    setDesktopAvailable(readCodevalancheDesktopModeFromGlobal().enabled)
    setDeveloperToolsAvailable(readCodevalancheDesktopDeveloperToolsAvailable())
  }, [])

  const paletteTerms = shortcutPaletteSearchTerms()
  const registryRows = listCodevalancheKeyboardShortcuts().filter(row => row.surface !== "desktop-menu" || desktopAvailable).map((row) => ({
    ...row,
    searchTerms: paletteTerms.get(row.id),
    label: settingsT(settingsKey(row.label)),
    description: settingsT(settingsKey(row.description)),
    rebind: row.rebind.kind === "fixed"
      ? { ...row.rebind, reason: settingsT(settingsKey(row.rebind.reason)) }
      : row.rebind,
  }))
  const rows = useMemo(
    () => applyCodevalancheKeyboardKeymapToRows(registryRows, keymap),
    [registryRows, keymap],
  )
  const visibleRows = useMemo(
    () => listCodevalancheKeyboardShortcutsForDeveloperTools(
      filterCodevalancheKeyboardShortcuts(listCodevalancheOfferedKeyboardShortcuts(rows), query, platform, describeShortcutGroup),
      developerToolsAvailable,
    ),
    [rows, query, platform, developerToolsAvailable],
  )
  // Search must still warn about other available commands outside its results.
  const activeRows = !query ? visibleRows : listCodevalancheKeyboardShortcutsForDeveloperTools(
    listCodevalancheOfferedKeyboardShortcuts(rows), developerToolsAvailable,
  )
  const groups = useMemo(
    () => listCodevalancheKeyboardShortcutGroups(visibleRows).map((group) => ({
      ...group,
      title: describeShortcutGroup(group.id),
    })),
    [visibleRows],
  )
  const labelsById = useMemo(
    () => new Map(rows.map((row) => [row.id, row.label] as const)),
    [rows],
  )

  async function saveChange(request: Promise<boolean>, draftToClose?: ShortcutDraft) {
    const saved = await request
    setSaveFailed(!saved)
    if (saved && draftToClose) setDraft(active => active === draftToClose ? null : active)
  }

  function startEditing(row: CodevalancheKeyboardShortcutRow) {
    setSaveFailed(false)
    const resolved = resolveCodevalancheKeyboardShortcutRow(row, keymap)
    setDraft({
      rowId: row.id,
      chord: resolved.customised ? resolved.chords[0] || null : null,
      conditionText: formatCodevalancheKeyboardConditionText(resolved.condition),
      error: null,
    })
  }

  /**
   * Removes the keys, not the command.
   *
   * Written as an explicit `chord: null` rather than by deleting the entry:
   * deleting means "no opinion", and the next launch would hand the shipped
   * chord straight back. The condition is carried over so re-assigning later
   * starts from the scope the user had chosen.
   */
  function removeBinding(row: CodevalancheKeyboardShortcutRow) {
    const resolved = resolveCodevalancheKeyboardShortcutRow(row, keymap)
    setDraft(null)
    void saveChange(setCodevalancheKeymapBinding(row.id, { chord: null, condition: resolved.condition }))
  }

  function saveDraft(current: ShortcutDraft) {
    if (!current.chord) {
      setDraft({ ...current, error: settingsT("settings.shortcuts.pressKeysThenSave") })
      return
    }
    const condition = parseCodevalancheKeyboardConditionText(current.conditionText)
    if (!condition.ok) {
      setDraft({
        ...current,
        error: settingsT("settings.shortcuts.invalidCondition", {
          condition: current.conditionText,
          contexts: listCodevalancheShortcutConditionChoices().map((choice) => choice.label).join(", "),
        }),
      })
      return
    }
    if (condition.condition?.context === "terminalFocus" && !condition.condition.negated
      && (current.rowId === "voice-mode" || terminalOwnsShortcut(current.chord, platform, readCodevalancheDesktopModeFromGlobal().platform !== "linux"))) {
      setDraft({ ...current, error: shortcutMessages().terminalConflict })
      return
    }
    void saveChange(setCodevalancheKeymapBinding(current.rowId, { chord: current.chord, condition: condition.condition }), current)
  }

  return (
    <section
      aria-labelledby="codevalanche-keyboard-shortcuts-title"
      className={SETTINGS_PAGE_CLASS}
      data-testid="codevalanche-keyboard-shortcuts-panel"
    >
      {/* One heading, no second reset. "Reset defaults" used to sit up here as
          well as in the Restore defaults card at the foot of the screen — two
          controls, the same effect, and the one you met first was the one with
          no explanation beside it. The card keeps it. */}
      <h2 id="codevalanche-keyboard-shortcuts-title" className={SETTINGS_PAGE_TITLE_CLASS}>
        {settingsT("settings.shortcuts.title")}</h2>

      {input.quickAsk ? (
        <CodevalancheDesktopQuickAskSettingsCard
          settings={normalizeCodevalancheDesktopQuickAskSettings(input.quickAsk.settings)}
          disabled={input.quickAsk.disabled}
          heldByOtherApp={input.quickAsk.heldByOtherApp === true}
          onChange={input.quickAsk.onChange}
        />
      ) : null}

      {/* Keep the search visible while scrolling, on the same surface as the
          Settings panel so it does not draw a dark strip around the field. */}
      <div className="sticky top-0 z-20 -mx-1 bg-[var(--cv-surface)] px-1 py-2">
        <SearchField
          ref={search}
          size="sm"
          value={query}
          aria-label={settingsT("settings.shortcuts.searchKeyboardShortcuts")}
          placeholder={settingsT("settings.shortcuts.searchShortcuts")}
          onValueChange={setQuery}
        />
        {saveFailed ? <InlineError>{shortcutMessages().saveFailed}</InlineError> : null}
      </div>

      {groups.length === 0 ? (
        <EmptyState message={settingsT("settings.shortcuts.noShortcutMatchesThatSearch")} actionLabel={settingsT("common.back")} onAction={() => {
          setQuery("")
          search.current?.focus()
        }} />
      ) : (
        groups.map((group) => (
          <section
            key={group.id}
            aria-labelledby={`codevalanche-shortcut-group-${group.id}`}
            className={SETTINGS_GROUP_CLASS}
            data-shortcut-group={group.id}
          >
            {/* The same group shape as every other Settings page: a title over the card, not a caption inside it. */}
            <h3 id={`codevalanche-shortcut-group-${group.id}`} className={SETTINGS_GROUP_TITLE_CLASS}>
              {group.title}
            </h3>
            <div className={PANEL_CARD_CLASS}>
            {group.rows.map((row) => (
              <CodevalancheKeyboardShortcutRowView
                key={row.id}
                row={row}
                platform={platform}
                keymap={keymap}
                registryRows={activeRows}
                draft={draft && draft.rowId === row.id ? draft : null}
                customised={Boolean(keymap[row.id])}
                conflicts={listCodevalancheKeyboardRowConflicts(activeRows, keymap, row.id, platform)}
                rivalLabels={listCodevalancheKeyboardChordRivals(activeRows, row.id, platform)
                  .flatMap((rivalId) => { const label = labelsById.get(rivalId); return label ? [label] : [] })}
                onEdit={() => startEditing(row)}
                onDraftChange={setDraft}
                onCancel={() => setDraft(null)}
                onSave={saveDraft}
                onReset={() => {
                  setDraft(null)
                  void saveChange(clearCodevalancheKeymapBinding(row.id))
                }}
                onRemove={() => removeBinding(row)}
              />
            ))}
            </div>
          </section>
        ))
      )}
    </section>
  )
}

export function CodevalancheKeyboardShortcutRowView(input: {
  row: CodevalancheKeyboardShortcutRow
  platform: CodevalancheKeyboardPlatform
  keymap: CodevalancheKeyboardKeymap
  registryRows: readonly CodevalancheKeyboardShortcutRow[]
  draft: ShortcutDraft | null
  customised: boolean
  conflicts: readonly CodevalancheKeyboardConflict[]
  rivalLabels: readonly string[]
  onEdit: () => void
  onDraftChange: (draft: ShortcutDraft) => void
  onCancel: () => void
  onSave: (draft: ShortcutDraft) => void
  onReset: () => void
  onRemove: () => void
}) {
  const editable = isCodevalancheKeyboardRowRebindable(input.row)
  const fixedReason = input.row.rebind.kind === "fixed" ? input.row.rebind.reason : null
  const condition = readDraftCondition(input.draft)
  const pendingConflicts = input.draft?.chord
    ? findCodevalancheKeyboardBindingConflicts(
        input.registryRows,
        input.keymap,
        input.row.id,
        { chord: input.draft.chord, condition },
        input.platform,
      )
    : []

  return (
    <div
      className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0"
      data-shortcut-id={input.row.id}
      data-shortcut-customised={input.customised ? "true" : undefined}
    >
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
              {input.row.label}
            </span>
            {input.row.surface === "desktop-menu" ? (
              <span className="shrink-0 rounded-md border border-[var(--cv-border-subtle)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
                {settingsT("settings.shortcuts.desktopApp")}</span>
            ) : null}
            {input.customised ? (
              <span className={cn(
                "shrink-0 rounded-md px-2 py-0 text-platform-caption font-medium",
                STATUS_TONE_BG_TEXT.info,
              )}>
                {settingsT("settings.shortcuts.changed")}</span>
            ) : null}
          </div>
          <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
            {input.row.description}
          </p>
          {input.rivalLabels.length > 0 ? (
            <p className="mt-1 text-platform-caption text-[var(--ui-text-placeholder)]">
              {settingsT("settings.shortcuts.alsoUsesTheseKeys").trimEnd()}{" "}{input.rivalLabels.join(", ")}
            </p>
          ) : null}
          {input.conflicts.length > 0 && !fixedReason ? (
            <p className="mt-1 flex items-start gap-2 text-platform-caption text-[var(--cv-warning)]">
              <Warning className="mt-1 size-[var(--cv-icon)] shrink-0" aria-hidden />
              <span>
                {settingsT("settings.shortcuts.sharesThisChordWith").trimEnd()}{" "}{input.conflicts.map((conflict) => conflict.label).join(", ")}.
              </span>
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {/* No keys, said out loud. A row the user removed the shortcut from
              used to render an empty gap where the chord had been, which reads
              as a rendering fault rather than as a choice. Edit still works
              from here, so assigning one again is the same gesture as changing
              one. */}
          {input.row.chords.length === 0 ? (
            <span className="rounded-md border border-dashed border-[var(--cv-border-strong)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
              {settingsT("settings.shortcuts.notAssigned")}</span>
          ) : null}
          {input.row.chords.map((chord, index) => (
            <Kbd
              dir="ltr"
              key={formatCodevalancheKeyboardChordId(chord)}
              className="h-auto min-h-5 font-sans"
            >
              {formatCodevalancheKeyboardShortcutChords(input.row, input.platform)[index]}
            </Kbd>
          ))}
          {editable && !input.draft ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={settingsT("settings.shortcuts.editRow", { row: input.row.label })}
              onClick={input.onEdit}
              className={cn("h-[var(--cv-control-sm)] px-2 text-platform-caption", PLATFORM_FOCUS_RING_INSET_CLASS)}
            >
              {settingsT("common.edit")}</Button>
          ) : null}
          {/* Remove the keys without removing the command. A user who never
              wants this chord to fire had no way to say so: the only controls
              were "change it to another chord" and "put the shipped one back".
              Removing leaves the command reachable from menus and the palette
              — it just stops answering a key. */}
          {editable && !input.draft && input.row.chords.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={settingsT("settings.shortcuts.removeRow", { row: input.row.label })}
              title={settingsT("settings.shortcuts.removeRow", { row: input.row.label })}
              onClick={input.onRemove}
              className="h-[var(--cv-control-sm)] w-7"
            >
              <Trash2 className="size-[var(--cv-icon)]" />
            </Button>
          ) : null}
          {editable && !input.draft && input.customised ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={settingsT("settings.common.resetRow", { row: input.row.label })}
              title={settingsT("settings.common.resetRow", { row: input.row.label })}
              onClick={input.onReset}
              className="h-[var(--cv-control-sm)] w-7"
            >
              <RotateCcw className="size-[var(--cv-icon)]" />
            </Button>
          ) : null}
          {fixedReason ? (
            <span
              title={fixedReason}
              className="shrink-0 text-platform-caption text-[var(--ui-text-placeholder)]"
            >
              {settingsT("settings.shortcuts.fixed")}</span>
          ) : null}
        </div>
      </div>

      {input.draft ? (
        <div className="mt-3 border-t border-[var(--cv-border-subtle)] pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <CodevalancheKeyboardShortcutRecorder
              platform={input.platform}
              chord={input.draft.chord}
              label={settingsT("settings.shortcuts.newShortcutForRow", { row: input.row.label })}
              onCapture={(chord) =>
                input.onDraftChange({ ...(input.draft as ShortcutDraft), chord, error: null })}
              onRejected={(message) =>
                input.onDraftChange({ ...(input.draft as ShortcutDraft), chord: null, error: message })}
              onCommit={() => input.onSave(input.draft as ShortcutDraft)}
              onCancel={input.onCancel}
            />
            {input.row.rebind.kind === "studio" ? (
              <Select
                value={input.draft.conditionText || EVERYWHERE_CHOICE}
                onValueChange={(value) =>
                  input.onDraftChange({
                    ...(input.draft as ShortcutDraft),
                    conditionText: value === EVERYWHERE_CHOICE ? "" : value,
                    error: null,
                  })}
              >
                <SelectTrigger presentation="caption" size="default"
                  aria-label={settingsT("settings.shortcuts.conditionForRow", { row: input.row.label })}
                  data-testid="codevalanche-shortcut-condition"
                  className="min-w-[calc(var(--cv-u)*256)] flex-1 border-[var(--cv-border-strong)] bg-[var(--cv-bg)] font-normal"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {listCodevalancheShortcutConditionChoices().map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <Button
              type="button"
              size="sm"
              onClick={() => input.onSave(input.draft as ShortcutDraft)}
              className="h-[var(--cv-control-md)] px-4 text-platform-caption"
            >
              {settingsT("common.save")}</Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={input.onCancel}
              className="h-[var(--cv-control-md)] px-4 text-platform-caption"
            >
              {settingsT("common.cancel")}</Button>
          </div>
          {input.draft.error ? (
            <InlineError className="mt-2">
              {input.draft.error}
            </InlineError>
          ) : null}
          {!input.draft.error && pendingConflicts.length > 0 ? (
            <p className="mt-2 flex items-start gap-2 text-platform-caption text-[var(--cv-warning)]">
              <Warning className="mt-1 size-[var(--cv-icon)] shrink-0" aria-hidden />
              <span>
                {describeConflicts(pendingConflicts)} {settingsT("settings.shortcuts.savingKeepsBothAndCodevalancheRunsWhicheverIt")}</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** A group's title in the reader's language, for the heading and for search (#205). */
function describeShortcutGroup(group: CodevalancheKeyboardShortcutGroupId): string {
  return settingsT(settingsKey(CODEVALANCHE_KEYBOARD_SHORTCUT_GROUP_TITLES[group]))
}

/**
 * Where a binding applies, in words (#205). The editor was a text field that
 * took `!composerFocus` and listed the raw ids as its help; each condition the
 * keymap can check is now one choice, so nothing has to be typed or decoded.
 * The value is still the condition text the keymap stores.
 */
const EVERYWHERE_CHOICE = "everywhere"

const CONDITION_CHOICE_KEYS: Readonly<Record<CodevalancheKeyboardContextId, {
  readonly only: CodevalancheSettingsLocaleKey
  readonly except: CodevalancheSettingsLocaleKey
}>> = {
  composerFocus: { only: "settings.shortcuts.condition.onlyComposerFocus", except: "settings.shortcuts.condition.exceptComposerFocus" },
  terminalFocus: { only: "settings.shortcuts.condition.onlyTerminalFocus", except: "settings.shortcuts.condition.exceptTerminalFocus" },
  sidePanelOpen: { only: "settings.shortcuts.condition.onlySidePanelOpen", except: "settings.shortcuts.condition.exceptSidePanelOpen" },
  paletteOpen: { only: "settings.shortcuts.condition.onlyPaletteOpen", except: "settings.shortcuts.condition.exceptPaletteOpen" },
}

export function listCodevalancheShortcutConditionChoices(): readonly { readonly value: string; readonly label: string }[] {
  return [
    { value: EVERYWHERE_CHOICE, label: settingsT("settings.shortcuts.condition.everywhere") },
    ...CODEVALANCHE_KEYBOARD_CONTEXTS.flatMap((context) => [
      { value: formatCodevalancheKeyboardConditionText({ context: context.id, negated: false }), label: settingsT(CONDITION_CHOICE_KEYS[context.id].only) },
      { value: formatCodevalancheKeyboardConditionText({ context: context.id, negated: true }), label: settingsT(CONDITION_CHOICE_KEYS[context.id].except) },
    ]),
  ]
}

function readDraftCondition(draft: ShortcutDraft | null): CodevalancheKeyboardCondition | null {
  if (!draft) return null
  const parsed = parseCodevalancheKeyboardConditionText(draft.conditionText)
  return parsed.ok ? parsed.condition : null
}

function describeConflicts(conflicts: readonly CodevalancheKeyboardConflict[]): string {
  return settingsT("settings.shortcuts.alreadyUsedByJoin", { join: conflicts.map((conflict) => conflict.label).join(", ") })
}
