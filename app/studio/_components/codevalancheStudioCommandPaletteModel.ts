import {
  translateCodevalancheStudio as studioT,
  type CodevalancheStudioLocaleKey,
} from "../../../lib/localization/codevalancheStudioLocalization.ts" // Lot G — G1 (UI-05b)
import {
  formatCodevalancheKeyboardShortcutById,
  listCodevalancheKeyboardShortcuts,
  type CodevalancheKeyboardPlatform,
  type CodevalancheKeyboardShortcutRow,
} from "../../../lib/ui/keyboard-shortcuts.ts"

export type CodevalancheStudioCommandPaletteAction =
  | "new-chat"
  | "find"
  | "previous-chat"
  | "next-chat"
  | "open-folder"
  | "toggle-file-tree"
  | "open-browser-tab"
  | "open-terminal"
  | "toggle-sidebar"
  | "toggle-side-panel"
  | "toggle-terminal"
  | "settings"

export type CodevalancheStudioCommandPaletteItem = {
  id: string
  title: string
  description: string
  group: string
  keywords?: readonly string[]
  shortcut?: string
}

export type CodevalancheStudioCommandPaletteIndexIntent = "next" | "previous" | "first" | "last"

export type CodevalancheStudioAppearancePreference = "system" | "light" | "dark"
export type CodevalancheStudioAppearancePaletteAction =
  | { readonly kind: "preference"; readonly preference: CodevalancheStudioAppearancePreference }
  | { readonly kind: "code-theme"; readonly codeThemeId: string }

export type CodevalancheStudioAppearancePaletteItem = Readonly<
  CodevalancheStudioCommandPaletteItem & {
    readonly action: CodevalancheStudioAppearancePaletteAction
    readonly icon: "system" | "light" | "dark" | "code-theme"
    readonly isActive: boolean
  }
>

/**
 * Lot G — G1 (UI-05b): a palette's words, from the reader's language. The
 * commands carry KEYS; their title, description and group are read through the
 * Studio translator whenever they are read -- never frozen at module load,
 * which happens before the language is known. The keywords stay English: they
 * are extra search aliases, and the localized title is searched as well.
 */
export type CodevalancheStudioCommandPaletteTranslate = (key: CodevalancheStudioLocaleKey) => string

type CodevalancheStudioCommandPaletteKeys = Readonly<{
  titleKey: CodevalancheStudioLocaleKey
  descriptionKey: CodevalancheStudioLocaleKey
  groupKey: CodevalancheStudioLocaleKey
}>

function command(
  id: CodevalancheStudioCommandPaletteAction,
  titleKey: CodevalancheStudioLocaleKey,
  descriptionKey: CodevalancheStudioLocaleKey,
  groupKey: CodevalancheStudioLocaleKey,
  keywords: readonly string[],
): Readonly<CodevalancheStudioCommandPaletteItem & CodevalancheStudioCommandPaletteKeys & { id: CodevalancheStudioCommandPaletteAction }> {
  return Object.freeze({
    id,
    titleKey,
    descriptionKey,
    groupKey,
    get title() { return studioT(titleKey) },
    get description() { return studioT(descriptionKey) },
    get group() { return studioT(groupKey) },
    keywords: Object.freeze([...keywords]),
  })
}

export const CODEVALANCHE_STUDIO_COMMAND_PALETTE_ITEMS = Object.freeze([
  command("new-chat", "studio.controls.palette.newChat", "studio.controls.palette.newChatDescription", "studio.controls.palette.groupChat", ["conversation", "draft"]),
  command("find", "studio.controls.palette.find", "studio.controls.palette.findDescription", "studio.controls.palette.groupChat", ["find", "history"]),
  command("previous-chat", "studio.controls.palette.previousChat", "studio.controls.palette.previousChatDescription", "studio.controls.palette.groupChat", ["navigate", "back"]),
  command("next-chat", "studio.controls.palette.nextChat", "studio.controls.palette.nextChatDescription", "studio.controls.palette.groupChat", ["navigate", "forward"]),
  command("open-folder", "studio.controls.palette.openFolder", "studio.controls.palette.openFolderDescription", "studio.controls.palette.groupWorkspace", ["project", "workspace"]),
  command("toggle-file-tree", "studio.controls.palette.openFiles", "studio.controls.palette.openFilesDescription", "studio.controls.palette.groupWorkspace", ["code", "editor", "side panel"]),
  command("open-browser-tab", "studio.controls.palette.openBrowser", "studio.controls.palette.openBrowserDescription", "studio.controls.palette.groupWorkspace", ["preview", "web", "side panel"]),
  command("open-terminal", "studio.controls.palette.openTerminal", "studio.controls.palette.openTerminalDescription", "studio.controls.palette.groupWorkspace", ["shell", "console", "side panel"]),
  command("toggle-sidebar", "studio.controls.palette.toggleSidebar", "studio.controls.palette.toggleSidebarDescription", "studio.controls.palette.groupView", ["chats", "navigation"]),
  command("toggle-side-panel", "studio.controls.palette.toggleSidePanel", "studio.controls.palette.toggleSidePanelDescription", "studio.controls.palette.groupView", ["right", "panel"]),
  command("toggle-terminal", "studio.controls.palette.toggleTerminal", "studio.controls.palette.toggleTerminalDescription", "studio.controls.palette.groupView", ["shell", "console", "side panel"]),
  command("settings", "studio.controls.palette.settings", "studio.controls.palette.settingsDescription", "studio.controls.palette.groupApp", ["preferences", "configuration"]),
])

const COMMAND_SHORTCUT_ROW_IDS: Readonly<Partial<Record<CodevalancheStudioCommandPaletteAction, string>>> = {
  "new-chat": "menu-new-chat",
  find: "menu-find",
  "previous-chat": "menu-previous-chat",
  "next-chat": "menu-next-chat",
  "open-folder": "menu-open-folder",
  "toggle-file-tree": "menu-toggle-file-tree",
  "open-browser-tab": "side-panel-browser",
  "open-terminal": "menu-open-terminal",
  "toggle-sidebar": "menu-toggle-sidebar",
  "toggle-side-panel": "menu-toggle-side-panel",
  "toggle-terminal": "menu-toggle-terminal",
  settings: "menu-settings",
}

/** Search in Settings by the same localized command name and synonyms. */
export function shortcutPaletteSearchTerms(
  translate: CodevalancheStudioCommandPaletteTranslate = studioT,
): ReadonlyMap<string, string> {
  const terms = new Map<string, string>()
  for (const item of CODEVALANCHE_STUDIO_COMMAND_PALETTE_ITEMS) {
    const rowId = COMMAND_SHORTCUT_ROW_IDS[item.id]
    if (rowId) terms.set(rowId, [translate(item.titleKey), ...(item.keywords ?? [])].join(" "))
  }
  return terms
}

/**
 * `rows` lets the caller pass the registry AFTER the user's keymap is applied,
 * so a palette entry advertises the chord that actually runs it. Defaulting to
 * the shipped rows keeps every existing caller correct on an untouched keymap.
 */
export function listCodevalancheStudioCommandPaletteItems(
  platform: CodevalancheKeyboardPlatform,
  rows: readonly CodevalancheKeyboardShortcutRow[] = listCodevalancheKeyboardShortcuts(),
  translate: CodevalancheStudioCommandPaletteTranslate = studioT, // Lot G — G1 (UI-05b)
): readonly Readonly<CodevalancheStudioCommandPaletteItem & { id: CodevalancheStudioCommandPaletteAction }>[] {
  return CODEVALANCHE_STUDIO_COMMAND_PALETTE_ITEMS.map((item) => {
    const rowId = COMMAND_SHORTCUT_ROW_IDS[item.id]
    const shortcut = rowId ? formatCodevalancheKeyboardShortcutById(rowId, platform, rows) : null
    return Object.freeze({
      id: item.id,
      title: translate(item.titleKey),
      description: translate(item.descriptionKey),
      group: translate(item.groupKey),
      keywords: item.keywords,
      ...(shortcut ? { shortcut } : {}),
    })
  })
}

function appearanceQueryTokens(query: string): string[] {
  const normalized = normalizeSearchText(query)
  return normalized ? normalized.split(" ") : []
}

function hasAppearanceTokenEqual(query: string, token: string): boolean {
  return appearanceQueryTokens(query).includes(token)
}

function hasAppearanceTokenPrefix(query: string, keyword: string): boolean {
  return appearanceQueryTokens(query).some((token) => token.length >= 2 && keyword.startsWith(token))
}

// Lot G — G1 (UI-05b): each appearance action's words, by preference.
const APPEARANCE_MODE_KEYS = {
  system: { title: "studio.controls.palette.themeSystem", description: "studio.controls.palette.themeSystemDescription" },
  light: { title: "studio.controls.palette.themeLight", description: "studio.controls.palette.themeLightDescription" },
  dark: { title: "studio.controls.palette.themeDark", description: "studio.controls.palette.themeDarkDescription" },
} as const satisfies Record<CodevalancheStudioAppearancePreference, { title: CodevalancheStudioLocaleKey; description: CodevalancheStudioLocaleKey }>

function appearanceModeItem(
  preference: CodevalancheStudioAppearancePreference,
  activePreference: CodevalancheStudioAppearancePreference,
  translate: CodevalancheStudioCommandPaletteTranslate,
): CodevalancheStudioAppearancePaletteItem {
  const title = translate(APPEARANCE_MODE_KEYS[preference].title)
  const description = translate(APPEARANCE_MODE_KEYS[preference].description)
  return Object.freeze({
    action: { kind: "preference" as const, preference },
    description,
    group: translate("studio.controls.palette.groupAppearance"),
    icon: preference,
    id: `appearance-mode:${preference}`,
    isActive: activePreference === preference,
    keywords: Object.freeze(["appearance", "theme", preference]),
    title,
  })
}

/**
 * A sidebar palette offers focused Appearance actions only after the
 * user starts asking about themes. Codevalanche keeps the same quiet-by-default,
 * active-variant behaviour while adapting the resulting actions to its own
 * global appearance runtime.
 */
export function buildCodevalancheStudioAppearancePaletteItems(input: {
  readonly activeCodeThemeId: string
  readonly codeThemes: readonly { readonly id: string; readonly label: string }[]
  readonly preference: CodevalancheStudioAppearancePreference
  readonly query: string
  readonly variant: "light" | "dark"
  /** Lot G — G1 (UI-05b): the Studio translator unless a test reads the keys. */
  readonly translate?: CodevalancheStudioCommandPaletteTranslate
}): CodevalancheStudioAppearancePaletteItem[] {
  const translate = input.translate ?? studioT
  const normalizedQuery = normalizeSearchText(input.query)
  if (!normalizedQuery) return []

  let modeItems: CodevalancheStudioAppearancePaletteItem[]
  if (
    hasAppearanceTokenEqual(normalizedQuery, "system") ||
    hasAppearanceTokenEqual(normalizedQuery, "auto") ||
    hasAppearanceTokenEqual(normalizedQuery, "automatic") ||
    hasAppearanceTokenEqual(normalizedQuery, "os")
  ) {
    modeItems = [appearanceModeItem("system", input.preference, translate)]
  } else if (hasAppearanceTokenEqual(normalizedQuery, "light")) {
    modeItems = [
      appearanceModeItem("light", input.preference, translate),
      appearanceModeItem("system", input.preference, translate),
    ]
  } else if (hasAppearanceTokenEqual(normalizedQuery, "dark")) {
    modeItems = [
      appearanceModeItem("dark", input.preference, translate),
      appearanceModeItem("system", input.preference, translate),
    ]
  } else if (
    hasAppearanceTokenPrefix(normalizedQuery, "theme") ||
    hasAppearanceTokenPrefix(normalizedQuery, "appearance")
  ) {
    const alternate = input.variant === "dark" ? "light" : "dark"
    modeItems = [
      appearanceModeItem(alternate, input.preference, translate),
      appearanceModeItem("system", input.preference, translate),
    ]
  } else {
    // The person's own words. The triggers above are English; a mode whose
    // TRANSLATED title or group carries every typed word is asked for too
    // (German "Darstellung", Romanian "temă întunecată", Japanese "ダーク"),
    // exactly as every other palette command is found by its translated title.
    const words = appearanceQueryTokens(normalizedQuery)
    modeItems = normalizedQuery.length < 2 ? [] : (["light", "dark", "system"] as const)
      .map((preference) => appearanceModeItem(preference, input.preference, translate))
      .filter((item) => {
        const searchable = normalizeSearchText(`${item.title} ${item.group}`)
        return words.every((word) => searchable.includes(word))
      })
  }

  const tokens = appearanceQueryTokens(normalizedQuery)
  const codeThemeItems = input.codeThemes
    .filter((theme) => {
      const searchable = normalizeSearchText(
        `appearance theme ${input.variant} code ${theme.id} ${theme.label}`,
      )
      return tokens.every((token) => searchable.includes(token))
    })
    .map((theme) => Object.freeze({
      action: { kind: "code-theme" as const, codeThemeId: theme.id },
      description: translate(input.variant === "dark" ? "studio.controls.palette.codeThemeDarkDescription" : "studio.controls.palette.codeThemeLightDescription"),
      group: translate("studio.controls.palette.groupAppearance"),
      icon: "code-theme" as const,
      id: `appearance-code:${input.variant}:${theme.id}`,
      isActive: input.activeCodeThemeId === theme.id,
      keywords: Object.freeze(["appearance", "theme", input.variant, theme.id]),
      title: theme.label,
    }))

  return [...modeItems, ...codeThemeItems]
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("en-US")
    .trim()
    .replace(/\s+/gu, " ")
}

function scoreCommandPaletteItem(item: CodevalancheStudioCommandPaletteItem, query: string, tokens: readonly string[]): number {
  const title = normalizeSearchText(item.title)
  if (title === query) return 0
  if (title.startsWith(query)) return 1
  const titleWords = title.split(" ")
  if (tokens.every((token) => titleWords.some((word) => word.startsWith(token)))) return 2
  if (title.includes(query)) return 3
  return 4
}

export function filterCodevalancheStudioCommandPaletteItems<T extends CodevalancheStudioCommandPaletteItem>(
  items: readonly T[],
  rawQuery: string,
): T[] {
  const query = normalizeSearchText(rawQuery)
  if (!query) return [...items]
  const tokens = query.split(" ")
  return items
    .map((item, index) => {
      const searchable = normalizeSearchText([
        item.title,
        item.description,
        item.group,
        item.id,
        ...(item.keywords || []),
      ].join(" "))
      return { item, index, searchable }
    })
    .filter(({ searchable }) => tokens.every((token) => searchable.includes(token)))
    .sort((left, right) => {
      const scoreDelta = scoreCommandPaletteItem(left.item, query, tokens)
        - scoreCommandPaletteItem(right.item, query, tokens)
      return scoreDelta || left.index - right.index
    })
    .map(({ item }) => item)
}

export function moveCodevalancheStudioCommandPaletteIndex(
  currentIndex: number,
  itemCount: number,
  intent: CodevalancheStudioCommandPaletteIndexIntent,
): number {
  if (!Number.isInteger(itemCount) || itemCount <= 0) return -1
  if (intent === "first") return 0
  if (intent === "last") return itemCount - 1
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= itemCount) {
    return intent === "previous" ? itemCount - 1 : 0
  }
  return intent === "previous"
    ? (currentIndex - 1 + itemCount) % itemCount
    : (currentIndex + 1) % itemCount
}
