"use client"

import { EmptyState } from "@/components/ui/screen-states"

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type KeyboardEvent as ReactKeyboardEvent } from "react"
import {restoreCodevalancheDialogFocus} from "./useCodevalancheStudioPanelFocusReturn"
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Files,
  FolderOpen,
  Earth as Globe2,
  MessageSquarePlus,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  PanelRight,
  Search,
  Settings,
  SquareTerminal,
  Sun,
  type IconComponent as LucideIcon,
} from "@/components/ui/icons"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import {
  formatCodevalancheKeyboardShortcutById,
  listCodevalancheKeyboardShortcuts,
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardPlatform,
} from "@/lib/ui/keyboard-shortcuts.ts"
import { useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime.ts"
import { applyCodevalancheKeyboardKeymapToRows } from "@/lib/ui/keyboard-keymap.ts"
import { isCodevalancheKeyboardCompositionActive } from '@/lib/ui/keyboard-surface-context.ts'
import {
  applyCodevalancheDesktopMenuKeyRouting,
  type CodevalancheDesktopMenuKeyRouting,
} from "@/lib/ui/keyboard-desktop-menu.ts"
import { readCodevalancheDesktopMenuKeyRouting } from "./useCodevalancheDesktopMenuKeyboard"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization" // Lot G — G1 (UI-05b)
import {
  listCodevalancheCodeThemes,
  setCodevalancheThemeCodeThemeId,
  setCodevalancheThemePreference,
} from "@/lib/ui/theme-state.ts"
import {
  buildCodevalancheStudioAppearancePaletteItems,
  filterCodevalancheStudioCommandPaletteItems,
  listCodevalancheStudioCommandPaletteItems,
  moveCodevalancheStudioCommandPaletteIndex,
  type CodevalancheStudioAppearancePaletteAction,
  type CodevalancheStudioCommandPaletteAction,
} from "./codevalancheStudioCommandPaletteModel"

const CODEVALANCHE_STUDIO_COMMAND_PALETTE_LIST_ID = "codevalanche-studio-command-palette-list"

const ICON_BY_ACTION: Readonly<Record<CodevalancheStudioCommandPaletteAction, LucideIcon>> = {
  "new-chat": MessageSquarePlus,
  find: Search,
  "previous-chat": ArrowLeft,
  "next-chat": ArrowRight,
  "open-folder": FolderOpen,
  "toggle-file-tree": Files,
  "open-browser-tab": Globe2,
  "open-terminal": SquareTerminal,
  "toggle-sidebar": PanelLeft,
  "toggle-side-panel": PanelRight,
  "toggle-terminal": SquareTerminal,
  settings: Settings,
}

const ICON_BY_APPEARANCE_ACTION: Readonly<Record<"system" | "light" | "dark" | "code-theme", LucideIcon>> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
  "code-theme": Palette,
}

type CodevalancheStudioCommandPaletteExtraItem = {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly group: string
  readonly keywords?: readonly string[]
  readonly shortcut?: string
  readonly isActive?: boolean
  readonly onSelect: () => void
}

type CodevalancheStudioPaletteItem = {
  readonly description: string
  readonly group: string
  readonly icon: LucideIcon
  readonly id: string
  readonly isActive: boolean
  readonly selection:
    | { readonly kind: "command"; readonly action: CodevalancheStudioCommandPaletteAction }
    | { readonly kind: "appearance"; readonly action: CodevalancheStudioAppearancePaletteAction }
    | { readonly kind: "custom"; readonly onSelect: () => void }
  readonly shortcut?: string
  readonly title: string
}

type CommandPaletteProps = {
  returnFocusRef?:RefObject<HTMLElement|null>
  composerHostRef?:RefObject<HTMLElement|null>
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelectAction: (action: CodevalancheStudioCommandPaletteAction) => void
  /** Commands that cannot run in the current window state are left out, never shown disabled. */
  hiddenActions?: ReadonlySet<string>
  /** Contextual navigation items (projects, waiting approvals, settings sections, panes). */
  extraItems?: readonly CodevalancheStudioCommandPaletteExtraItem[]
  previewAppearance?: PaletteAppearance
}

type PaletteAppearance = Pick<ReturnType<typeof useCodevalancheAppearance>, "state" | "variant"> & {
  /** The owning surface applies the mutation. Vitrina keeps it in memory. */
  updateState: (update: (state: PaletteAppearance["state"]) => PaletteAppearance["state"]) => void
}

export function CodevalancheStudioCommandPalette(input: CommandPaletteProps) {
  return <Dialog open={input.open} onOpenChange={input.onOpenChange}>
    <DialogContent closeLabel={studioT("studio.core.close")} showCloseButton={false}
      onCloseAutoFocus={event=>{if(input.returnFocusRef){event.preventDefault();restoreCodevalancheDialogFocus(input.returnFocusRef.current,input.composerHostRef?.current??null)}}}
      className="top-[18%] translate-y-0 gap-0 overflow-hidden border-[var(--ui-border-default)] bg-[var(--ui-bg-surface)] p-0 shadow-2xl sm:max-w-[var(--cv-size-command-dialog)]"
      data-testid="codevalanche-studio-command-palette">
      {input.previewAppearance
        ? <CommandPaletteBody {...input} appearance={input.previewAppearance} />
        : <LiveCommandPaletteBody {...input} />}
    </DialogContent>
  </Dialog>
}

function LiveCommandPaletteBody(input: CommandPaletteProps) {
  const appearance = useCodevalancheAppearance()
  return <CommandPaletteBody {...input} appearance={appearance} />
}

function CommandPaletteBody(input: CommandPaletteProps & { appearance: PaletteAppearance }) {
  const { state: appearanceState, updateState, variant: appearanceVariant } = input.appearance
  const { translator, t: studioT } = useCodevalancheStudioLocalization()
  const [query, setQuery] = useState("")
  const [activeId, setActiveId] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [keyboardPlatform, setKeyboardPlatform] = useState<CodevalancheKeyboardPlatform>("other")
  const [desktopMenuKeyRouting, setDesktopMenuKeyRouting] = useState<CodevalancheDesktopMenuKeyRouting>("none")
  useEffect(()=>{if(!input.open){setQuery("");setActiveId(null)}},[input.open])
  useEffect(() => {
    setKeyboardPlatform(resolveCodevalancheKeyboardPlatform(typeof navigator === "undefined" ? null : navigator))
    setDesktopMenuKeyRouting(readCodevalancheDesktopMenuKeyRouting())
  }, [])
  const keymap = useCodevalancheKeymap()
  // Palette hints print the chord the user has, not the one Codevalanche
  // shipped -- and only a chord that runs here: in a browser tab no "Desktop
  // app" row can run, so none of their chords is printed.
  const keyboardRows = useMemo(
    () => applyCodevalancheDesktopMenuKeyRouting(
      applyCodevalancheKeyboardKeymapToRows(listCodevalancheKeyboardShortcuts(), keymap),
      desktopMenuKeyRouting,
    ),
    [keymap, desktopMenuKeyRouting],
  )
  // R3-14: the chord that opens this palette, from the registry and the
  // person's keymap. It was a hard-coded Command glyph beside "K" -- the macOS
  // spelling, on Windows, where the key is Ctrl+K -- and it stayed "K" after a
  // rebind. A removed shortcut prints nothing.
  const paletteChord = formatCodevalancheKeyboardShortcutById("command-palette", keyboardPlatform, keyboardRows) || null
  const visibleItems = useMemo<CodevalancheStudioPaletteItem[]>(
    () => {
      const commandItems = filterCodevalancheStudioCommandPaletteItems(
        listCodevalancheStudioCommandPaletteItems(keyboardPlatform, keyboardRows),
        query,
      ).filter(item => !input.hiddenActions?.has(item.id)).map((item) => ({
        ...item,
        icon: ICON_BY_ACTION[item.id],
        isActive: false,
        selection: { kind: "command" as const, action: item.id },
      }))
      const extraItems = filterCodevalancheStudioCommandPaletteItems(
        (input.extraItems ?? []).map((item) => ({
          id: item.id,
          title: item.title,
          description: item.description ?? "",
          group: item.group,
          keywords: item.keywords,
          shortcut: item.shortcut,
        })),
        query,
      ).map((matched) => {
        const original = input.extraItems!.find((candidate) => candidate.id === matched.id)!
        return {
          ...matched,
          icon: ArrowRight,
          isActive: original.isActive === true,
          selection: { kind: "custom" as const, onSelect: original.onSelect },
        }
      })
      const appearanceItems = buildCodevalancheStudioAppearancePaletteItems({
        activeCodeThemeId: appearanceState.codeThemeIds[appearanceVariant],
        codeThemes: listCodevalancheCodeThemes(appearanceVariant),
        preference: appearanceState.preference,
        query,
        variant: appearanceVariant,
      }).map((item) => ({
        ...item,
        icon: ICON_BY_APPEARANCE_ACTION[item.icon],
        selection: { kind: "appearance" as const, action: item.action },
      }))
      return [...commandItems, ...extraItems, ...appearanceItems]
    },
    [appearanceState, appearanceVariant, input.extraItems, input.hiddenActions, keyboardPlatform, keyboardRows, query, translator.locale, translator.pseudo],
  )
  // Pin the first match before it is painted, even during rapid typing.
  // If it disappears, Enter must wait for a new choice or a new search.
  const firstId = visibleItems[0]?.id
  useLayoutEffect(() => {
    if (input.open && activeId === null && firstId !== undefined) setActiveId(firstId)
  }, [input.open, activeId, firstId])
  const boundedActiveIndex = visibleItems.findIndex(item => item.id === activeId)
  const activeItem = boundedActiveIndex >= 0 ? visibleItems[boundedActiveIndex] : null
  const activeDescendant = activeItem ? `codevalanche-studio-command-palette-option-${activeItem.id}` : undefined

  useEffect(() => {
    if (!input.open || !activeDescendant) return
    const list = listRef.current
    const option = list?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!list || !option) return
    if (boundedActiveIndex === 0) {
      list.scrollTop = 0
      return
    }
    // Layout coordinates stay correct while the popup's entry scale changes.
    // Only this list moves: scrollIntoView could also move the dialog/page,
    // and smooth scrolling would lag behind rapid key presses.
    const rowTop = option.offsetTop
    const rowBottom = rowTop + option.offsetHeight
    if (rowTop < list.scrollTop) list.scrollTop = rowTop
    else if (rowBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = rowBottom - list.clientHeight
    }
  }, [activeDescendant, boundedActiveIndex, input.open, query])

  function selectItem(item: CodevalancheStudioPaletteItem) {
    input.onOpenChange(false)
    if (item.selection.kind === "command") {
      input.onSelectAction(item.selection.action)
      return
    }
    if (item.selection.kind === "custom") {
      item.selection.onSelect()
      return
    }
    const appearanceAction = item.selection.action
    if (appearanceAction.kind === "preference") {
      updateState((state) => setCodevalancheThemePreference(state, appearanceAction.preference))
      return
    }
    updateState((state) =>
      setCodevalancheThemeCodeThemeId(state, appearanceVariant, appearanceAction.codeThemeId),
    )
  }

  function handleInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (isCodevalancheKeyboardCompositionActive(event)) return
    const intent = event.key === "ArrowDown"
      ? "next"
      : event.key === "ArrowUp"
        ? "previous"
        : event.key === "Home"
          ? "first"
          : event.key === "End"
            ? "last"
            : null
    if (intent) {
      event.preventDefault()
      const next = moveCodevalancheStudioCommandPaletteIndex(boundedActiveIndex, visibleItems.length, intent)
      if (next >= 0) setActiveId(visibleItems[next].id)
      return
    }
    if (event.key !== "Enter" || event.nativeEvent.isComposing || !activeItem) return
    event.preventDefault()
    selectItem(activeItem)
  }

  return (
    <>
        <DialogHeader className="sr-only">
          <DialogTitle>{studioT("studio.controls.palette.title")}</DialogTitle>
          <DialogDescription>
            {studioT("studio.controls.palette.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="flex h-14 items-center gap-3 border-b border-[var(--ui-border-subtle)] px-4">
          <Search className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-muted)]" aria-hidden />
          <Input
            ref={searchRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveId(null)
            }}
            onKeyDown={handleInputKeyDown}
            role="combobox"
            aria-label={studioT("studio.controls.palette.searchLabel")}
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={CODEVALANCHE_STUDIO_COMMAND_PALETTE_LIST_ID}
            aria-activedescendant={activeDescendant}
            placeholder={studioT("studio.controls.palette.placeholder")}
            autoFocus
            className="h-12 border-0 bg-transparent px-0 text-base shadow-none focus-visible:ring-0"
          />
          {paletteChord ? (
            <span
              data-testid="codevalanche-studio-command-palette-chord"
              className="flex shrink-0 items-center gap-1 rounded-md border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] px-2 py-1 text-platform-caption text-[var(--ui-text-muted)]"
            >
              {paletteChord}
            </span>
          ) : null}
        </div>
        <div
          ref={listRef}
          id={CODEVALANCHE_STUDIO_COMMAND_PALETTE_LIST_ID}
          role="listbox"
          aria-label={studioT("studio.controls.palette.title")}
          className="relative max-h-[var(--cv-size-command-palette-max-h)] overflow-y-auto p-2"
        >
          {visibleItems.length === 0 ? (
            <EmptyState message={studioT("studio.controls.palette.empty")} actionLabel={studioT("studio.core.clear")} onAction={() => {
              setQuery("")
              setActiveId(null)
              searchRef.current?.focus()
            }} />
          ) : visibleItems.map((item, index) => {
            const Icon = item.icon
            const active = index === boundedActiveIndex
            const showGroup = index === 0 || visibleItems[index - 1]?.group !== item.group
            return (
              <div key={item.id}>
                {showGroup ? (
                  <div className="px-2 pb-1 pt-2 text-platform-caption font-semibold uppercase tracking-[var(--cv-tracking-eyebrow)] text-[var(--ui-text-muted)] first:pt-1">
                    {item.group}
                  </div>
                ) : null}
                <button
                  id={`codevalanche-studio-command-palette-option-${item.id}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-testid={`codevalanche-studio-command-palette-action-${item.id}`}
                  onMouseMove={() => {
                    if (!listRef.current?.contains(document.activeElement)) setActiveId(item.id)
                  }}
                  onFocus={() => setActiveId(item.id)}
                  onClick={() => selectItem(item)}
                  className={cn(
                    "cv-interactive flex min-h-12 w-full items-center gap-3 rounded-lg px-2 py-2 text-start",
                    PLATFORM_FOCUS_RING_INSET_CLASS,
                    active
                      ? "bg-[var(--ui-bg-surface-hover)] text-[var(--ui-text-primary)]"
                      : "text-[var(--ui-text-secondary)] hover:bg-[var(--ui-bg-surface-hover)] hover:text-[var(--ui-text-primary)]",
                  )}
                >
                  <span className={cn(
                    "cv-interactive grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)]",
                    active ? "text-[var(--ui-text-primary)]" : "text-[var(--ui-text-muted)]",
                  )}>
                    <Icon className="size-[var(--cv-icon)]" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cn("block text-platform-label font-medium", item.id.startsWith("task:") ? "[overflow-wrap:anywhere]" : "truncate")}>{item.title}</span>
                    <span className="block truncate text-platform-caption text-[var(--ui-text-muted)]">
                      {item.description}
                    </span>
                  </span>
                  {item.isActive ? (
                    <Check className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-brand-accent)]" aria-label={studioT("studio.controls.palette.active")} />
                  ) : item.shortcut ? (
                    <span className="shrink-0 rounded-md border border-[var(--ui-border-subtle)] px-2 py-0 font-mono text-platform-caption text-[var(--ui-text-muted)]">
                      {item.shortcut}
                    </span>
                  ) : null}
                </button>
              </div>
            )
          })}
        </div>
        <div className="flex items-center gap-3 border-t border-[var(--ui-border-subtle)] px-4 py-2 text-platform-caption text-[var(--ui-text-muted)]">
          {visibleItems.length > 0 ? <span>{studioT("studio.controls.palette.hintNavigate")}</span> : null}
          {activeItem ? <span>{studioT("studio.controls.palette.hintRun")}</span> : null}
          <span>{studioT("studio.controls.palette.hintClose")}</span>
        </div>
    </>
  )
}
