"use client"

import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"

import { FullscreenLayer } from "@/components/ui/dialog"

import { DialogSurface } from "@/components/ui/dialog"
import { noteCodevalancheModelPickerClose, readCodevalancheModelPickerCloseReason } from "./codevalancheModelPickerCloseTrace"
import type { CodevalancheChatModelsStatus } from "./codevalancheStudioChatModelsResponse"
export type { CodevalancheChatModelsFallbackReason, CodevalancheChatModelsResponse, CodevalancheChatModelsStatus } from "./codevalancheStudioChatModelsResponse"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { useBrowserRemoteSurface } from "../../../lib/browser-remote/BrowserRemoteSurfaceContext.tsx"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "./codevalancheStudioNavigationEvents"
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { CODEVALANCHE_MODEL_FAVORITES_MAX, type CodevalancheModelFavoritesPreference } from "@/lib/desktop/settings/modelFavoritesSettings"
import type { CodevalancheModelFavoriteToggleResult, CodevalancheModelFavoriteToggleTarget } from "./useCodevalancheModelFavoritesToggle"
import { Check, ChevronDown, Star, Zap } from "@/components/ui/icons"

import {
  PLATFORM_FOCUS_RING_INSET_CLASS,
  PLATFORM_TRANSITION_COLORS_CLASS,
} from "@/lib/ui/interaction-styles"
import { ProviderIcon } from "./ProviderIcon.tsx"
import {
  describeCodevalancheStudioHarnessAvailability,
  type CodevalancheStudioHarnessAvailability,
} from "./codevalancheStudioStartHarnessModel.ts"
import type { CodevalancheHarnessId } from "../../../lib/ai/codevalancheHarnessRegistry.ts"
import { CodevalancheChatModelEmptyStateRoutes } from "@/app/studio/_components/CodevalancheChatModelEmptyStateRoutes"
import {
  CODEVALANCHE_CHAT_MODEL_AUTO_ID,
} from "./codevalancheChatModelPolicy"
import type { ChatModelIntelligenceLevel } from "./codevalancheChatModelPolicy"
import type { CodevalancheProviderConnectionEntry } from "@/lib/ai/codevalancheProviderConnections"
import {
  describeCodevalancheProviderCatalogRows,
  type CodevalancheProviderCatalogRow,
  type CodevalancheProviderCatalogState,
} from "./codevalancheStudioProviderCatalogRows"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog"
import { resolveCodevalancheStudioComposerModelReadiness } from "./codevalancheStudioComposerModelReadiness"
import {
  isCodevalancheStudioModelHarnessExecutable,
  isCodevalancheStudioRetiredPickerModel,
  listCodevalancheStudioModelHarnessChoices,
  listCodevalancheStudioSelectableModels,
  resolveCodevalancheStudioModelChosenAccountLabel,
} from "./codevalancheStudioModelPickerCatalog"
import {
  getCodevalancheStudioModelBrandDriverId,
  getCodevalancheStudioShownModelBrandDriverId,
  getCodevalancheStudioModelDriverId,
  getCodevalancheStudioModelSourceLabel,
  sanitizeCodevalancheModelPickerTestId,
} from "./codevalancheStudioModelPickerGroups"
import {
  resolveCodevalancheModelPickerKeyboardIntent,
  resolveCodevalancheModelPickerNextFocusIndex,
  resolveCodevalancheModelPickerTypeaheadCharacter,
} from "./codevalancheStudioModelPickerKeyboard"
import {
  CHAT_MODEL_PICKER_FIXED_HEIGHT_PX,
  CHAT_MODEL_PICKER_ROOT_WIDTH_PX,
  resolveCodevalancheStudioModelPickerAnchor,
  type CodevalancheStudioModelPickerAnchor,
} from "./codevalancheStudioModelPickerGeometry"
import {
  buildCodevalancheStudioCarbonPickerProjection,
  carbonAccountWithAuth,
  describeCarbonPickerAuthKind,
  filterCodevalancheStudioCarbonSearchRows,
  formatCarbonPickerModelName,
  type CarbonPickerAccountSection,
  type CarbonPickerModelRow,
  type CarbonPickerProviderTab,
  type CarbonPickerUnavailableRow,
} from "./codevalancheStudioModelPickerCarbonModel"
import { CodevalancheStudioModelPickerAutoToggle } from "./CodevalancheStudioModelPickerAutoToggle"
import type { CodevalancheStudioConfiguredModelPickerBinding } from "./CodevalancheStudioNativeDefaultModelOptions.tsx"
import { listAgentChatConfiguredPickerRows, isAgentChatConfiguredPickerBinding } from "./containers/agentChatNativeDefaultSelection.ts"
export {
  CODEVALANCHE_CHAT_MODEL_AUTO_ID,
  coerceChatModelIntelligence,
  getChatModelAvailableIntelligence,
  getChatModelDefaultIntelligence,
  getChatModelIntelligence,
  getChatModelIntelligenceLabel,
  getChatModelIntelligenceSet,
  normalizeChatModelPolicyTier,
  toCodevalancheChatModelPolicyOption,
} from "./codevalancheChatModelPolicy"
export type { ChatModelIntelligenceLevel, CodevalancheChatModelOptionTier } from "./codevalancheChatModelPolicy"
export type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog"
export {
  CHAT_MODEL_PICKER_FIXED_HEIGHT_PX,
  CHAT_MODEL_PICKER_GAP_PX,
  CHAT_MODEL_PICKER_MIN_ROWS,
  CHAT_MODEL_PICKER_ROOT_WIDTH_PX,
  CHAT_MODEL_PICKER_VIEWPORT_HEIGHT_SHARE,
  CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX,
} from "./codevalancheStudioModelPickerGeometry"
export type { CodevalancheStudioModelPickerAnchor } from "./codevalancheStudioModelPickerGeometry"
export type { CodevalancheProviderCatalogState } from "./codevalancheStudioProviderCatalogRows"

// Carbon (Neon, 24 Nov 2026) on Maintainer's tokens: a 40 px rail of 32 px tabs,
// 32 px single-line rows, 12 px text everywhere in the list.
const PICKER_SURFACE_CLASS = "cv-surface-enter pointer-events-auto fixed flex overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-[var(--ui-text-primary)] shadow-[var(--shadow-lg)]"
const PICKER_RAIL_CLASS = "flex w-[var(--cv-control-lg)] shrink-0 flex-col items-center gap-1 overflow-y-auto overscroll-contain border-e border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] py-1 [scrollbar-width:none]"
const PICKER_RAIL_TAB_CLASS = [
  "relative flex size-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] border border-transparent ui-hover-surface",
  PLATFORM_TRANSITION_COLORS_CLASS,
  PLATFORM_FOCUS_RING_INSET_CLASS,
  "text-[var(--ui-text-muted)]",
].join(" ")
const PICKER_RAIL_TAB_ACTIVE_CLASS = "border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-[var(--ui-text-primary)] shadow-xs"
const PICKER_LIST_CLASS = "min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 [scrollbar-gutter:stable]"
const PICKER_ACTIVE_TEXT_CLASS = "font-medium text-[var(--ui-text-primary)]"
const PICKER_CHECK_CLASS = "size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-neutral-700)]"
const PICKER_TOGGLE_IDLE_CLASS = "bg-[var(--codevalanche-neutral-300)]"
const PICKER_HEADING_CLASS = "flex min-h-[var(--cv-control-sm)] items-center gap-2 px-2 text-platform-caption font-medium text-[var(--ui-text-muted)] select-none"
const PICKER_NOTE_CLASS = "px-2 py-2 text-platform-caption text-[var(--ui-text-muted)]"
const PICKER_MENU_ITEM_CLASS = [
  "flex min-h-[var(--cv-control-md)] w-full items-center justify-between gap-2 rounded-[var(--cv-radius-control)] px-2 text-start text-platform-caption ui-hover-surface",
  PLATFORM_TRANSITION_COLORS_CLASS,
  PLATFORM_FOCUS_RING_INSET_CLASS,
  "text-[var(--ui-text-secondary)]",
].join(" ")
const PICKER_ROW_CLASS = [
  "group flex min-h-[var(--cv-control-md)] w-full items-center gap-1 rounded-[var(--cv-radius-control)] ps-2 pe-1 text-platform-caption ui-hover-surface",
  PLATFORM_TRANSITION_COLORS_CLASS,
  "text-[var(--ui-text-secondary)]",
  // A focused row is shown by its highlight, never a ring (Maintainer, 25 Nov 2026: the
  // ring on the row the menu opens on). Arrow keys still show where focus is.
  "has-[:focus-visible]:bg-[var(--ui-bg-surface-hover)] has-[:focus-visible]:text-[var(--ui-text-primary)]",
].join(" ")
const PICKER_ROW_ACTIVE_CLASS = "bg-[var(--ui-bg-surface-hover)] text-[var(--ui-text-primary)]"
const PICKER_STAR_CLASS = [
  "flex size-[var(--cv-control-sm)] shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] ui-hover-surface",
  PLATFORM_FOCUS_RING_INSET_CLASS,
  "text-[var(--ui-text-muted)]",
].join(" ")
const PICKER_BADGE_CLASS = "shrink-0 rounded-[var(--cv-radius-control)] border border-[var(--ui-border-subtle)] px-1 text-platform-caption leading-4 text-[var(--ui-text-muted)]"

function hideUnrunnableCarbonFavorites<T extends { readonly favoriteRows: readonly CarbonPickerModelRow[] }>(
  projection: T,
  canRun: (model: CodevalancheChatModelOption) => boolean,
): T {
  const favoriteRows = projection.favoriteRows.filter(row => !row.option || canRun(row.option))
  return favoriteRows.length === projection.favoriteRows.length ? projection : { ...projection, favoriteRows }
}

export function getChatModelShortLabel(label: string): string {
  return (
    label
      .replace(/^Google\s+/i, "")
      .replace(/^OpenAI\s+/i, "")
      .trim() || label
  )
}

export function getChatModelTriggerShortLabel(label: string): string {
  // Owner, 12 Oct 2026: the short name keeps Codex's spelling. Only the "GPT-" /
  // "GPT " prefix goes and the rest stays byte-exact: "GPT-6-Astra" -> "6-Astra".
  const gptShort = label.replace(/^GPT[-\s]?/i, "")
  return (
    gptShort
      .replace(/^Gemini\s+/i, "")
      .replace(/^Claude\s+/i, "")
      .trim() || getChatModelShortLabel(label)
  )
}

/** The tab "all models" lands on, and where the journeys find it: the chat's own family first. */
export function resolveCodevalancheStudioCarbonAllModelsTab(input: {
  readonly activeFamilyId: string | null
  readonly providerTabs: readonly { readonly familyId: string }[]
}): string | null {
  return input.activeFamilyId ?? input.providerTabs[0]?.familyId ?? null
}

export function CodevalancheStudioModelPicker(input: {
  anchor: CodevalancheStudioModelPickerAnchor | null
  side?: "top" | "bottom"
  availableIntelligenceSet: ReadonlySet<ChatModelIntelligenceLevel>
  /** Which harnesses are installed here; `null` means the inventory has not answered. */
  harnessAvailability?: ReadonlyMap<CodevalancheHarnessId, CodevalancheStudioHarnessAvailability> | null
  /** The per-provider connection verdicts: why a row cannot run. */
  providerConnections?: readonly CodevalancheProviderConnectionEntry[] | null
  /** Per-provider catalog states, rendered as notes, never as options. */
  providerCatalogs?: readonly CodevalancheProviderCatalogState[] | null
  defaultModelId?: string | null
  containerRef: RefObject<HTMLDivElement | null>
  disabled: boolean
  fallbackNote: string
  /** The list is empty because the READ failed: offer a retry, not "connect an AI". */
  loadFailed?: boolean
  onRetryLoad?: () => void
  onOpenChange: (nextOpen: boolean | ((previous: boolean) => boolean)) => void
  onSelectIntelligence: (level: ChatModelIntelligenceLevel) => void
  onSelectModelIntelligence: (modelId: string, level: ChatModelIntelligenceLevel) => void
  onSelectModelId: (modelId: string) => void
  onViewChange: (view: "root" | "models" | ((current: "root" | "models") => "root" | "models")) => void
  open: boolean
  orderedModelOptions: CodevalancheChatModelOption[]
  /** null is an unresolved profile preference; undefined retains legacy callers. */
  modelFavorites?: CodevalancheModelFavoritesPreference | null
  /** The star on a row; absent, no star is drawn. */
  onToggleFavorite?: (input: { slotId: string | null; target: CodevalancheModelFavoriteToggleTarget }) => Promise<CodevalancheModelFavoriteToggleResult>
  favoriteOriginalModelOptions?: readonly CodevalancheChatModelOption[]
  favoriteAccountSelections?: Readonly<Record<string, string>>
  selectedIntelligence: ChatModelIntelligenceLevel | null
  selectedIntelligenceLabel: string
  selectedModel: CodevalancheChatModelOption | null
  selectedModelId?: string
  selectedModelShortLabel: string
  selectedModelTriggerShortLabel: string
  status: CodevalancheChatModelsStatus
  triggerLabel: string
  triggerTitle: string
  statusDetail?: string | null
  view: "root" | "models"
  desktopMode?: boolean
  workspaceId?: string | null
  conversationId?: string | null
  /** Standing per-provider "usage limit reached" flags, keyed by driver id. */
  providerLimitFlags?: Readonly<Record<string, { severity: "reached"; resetText: string | null }>>
} & CodevalancheStudioConfiguredModelPickerBinding) {
  const { t: studioT, translator: studioTranslator } = useCodevalancheStudioLocalization()
  const coordinator = useCodevalancheStudioCoordinator()
  const browserRemote = useBrowserRemoteSurface()
  // Keep a PC-offered selection named during its read (display continuity only).
  const hasBrowserModelName = browserRemote && input.selectedModel !== null
  const selectedModelChipLabel = browserRemote && input.selectedModel
    ? getChatModelTriggerShortLabel(input.selectedModel.label)
    : input.selectedModelTriggerShortLabel
  const [query, setQuery] = useState("")
  const [selectedTab, setSelectedTab] = useState<string | null>(null)
  // A tab set before the chat's model had a family in the list (no model row yet):
  // it moves to that model's tab once the family is known, unless the person picks another.
  const provisionalTabRef = useRef(false)
  const [favoriteLimitNotice, setFavoriteLimitNotice] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const modelListRef = useRef<HTMLDivElement | null>(null)
  const wasOpenRef = useRef(false)
  const [sideAnchor, setSideAnchor] = useState<CodevalancheStudioModelPickerAnchor | null>(null)
  useLayoutEffect(() => {
    // A closed menu forgets where it last opened.
    if (!input.open) {
      setSideAnchor(null)
      return
    }
    if (!input.side || !input.anchor || !triggerRef.current) return
    setSideAnchor(resolveCodevalancheStudioModelPickerAnchor({
      trigger: triggerRef.current.getBoundingClientRect(),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      direction: input.anchor.direction,
      side: input.side,
    }))
  }, [input.open, input.side, input.anchor])
  const anchor = input.side ? sideAnchor ?? input.anchor : input.anchor
  const autoModel = input.orderedModelOptions.find((model) => model.id === CODEVALANCHE_CHAT_MODEL_AUTO_ID) || null
  const configuredRows = useMemo(() => input.onSelectRunModelChoice ? listAgentChatConfiguredPickerRows(input.configuredConnectionInventory) : [], [input.configuredConnectionInventory, input.onSelectRunModelChoice])
  const modelOptions = useMemo(
    () => listCodevalancheStudioSelectableModels(input.orderedModelOptions)
      .filter((model) => model.id !== CODEVALANCHE_CHAT_MODEL_AUTO_ID)
      .filter(isCodevalancheStudioModelHarnessExecutable)
      .filter(model => !isAgentChatConfiguredPickerBinding(model.modelChoice, input.configuredConnectionInventory, configuredRows)),
    [input.orderedModelOptions, input.configuredConnectionInventory, configuredRows],
  )
  // The rows that cannot run, each with the reason the composer would give; a
  // row with no nameable reason stays out.
  const unavailableModelRows = useMemo(() => {
    const offered = new Set(modelOptions.map((model) => model.id))
    return input.orderedModelOptions
      .filter((model) => !isCodevalancheStudioRetiredPickerModel(model))
      .filter((model) => model.id !== CODEVALANCHE_CHAT_MODEL_AUTO_ID && !offered.has(model.id))
      .map((model) => ({
        model,
        reason: resolveCodevalancheStudioComposerModelReadiness({ option: model, connections: input.providerConnections ?? null }).reason,
      }))
      .filter((row): row is { model: CodevalancheChatModelOption; reason: NonNullable<typeof row.reason> } => row.reason !== null)
  }, [input.orderedModelOptions, input.providerConnections, modelOptions])
  // Nothing in the list can run: the retry, the loading line or the ways to connect one.
  const nothingToRun = modelOptions.length === 0 && configuredRows.length === 0 && !query.trim()
  const providerCatalogRows = useMemo(() => describeCodevalancheProviderCatalogRows(input.providerCatalogs), [input.providerCatalogs])
  // Only the favorites that can run here are listed (owner, 30 Oct 2026): a
  // favorite that cannot run is hidden, never a disabled row, and comes back
  // by itself once its AI is connected.
  const carbon = useMemo(() => hideUnrunnableCarbonFavorites(buildCodevalancheStudioCarbonPickerProjection({
    modelOptions,
    unavailableModelRows,
    configuredConnectionInventory: input.configuredConnectionInventory,
    selectedModel: input.selectedModel,
    selectedModelId: input.selectedModelId ?? "",
    selectedRunModelChoice: input.selectedRunModelChoice,
    defaultModelId: input.defaultModelId,
    modelFavorites: input.modelFavorites,
    providerLimitFlags: input.providerLimitFlags,
    providerCatalogRows,
    canSelectRunModelChoice: Boolean(input.onSelectRunModelChoice),
    automaticLabel: studioT("studio.modelPicker.carbon.automatic"),
  }), model => resolveCodevalancheStudioComposerModelReadiness({ option: model, connections: input.providerConnections ?? null }).runnable), [modelOptions, unavailableModelRows, input.configuredConnectionInventory, input.selectedModel, input.selectedModelId,
    input.selectedRunModelChoice, input.defaultModelId, input.modelFavorites, input.providerLimitFlags, providerCatalogRows, input.onSelectRunModelChoice, studioTranslator, input.providerConnections])
  const favoritesLoading = input.modelFavorites === null
  const allModelsTab = resolveCodevalancheStudioCarbonAllModelsTab(carbon)
  // Favorites first when there are some (or while they load); else the chat's own family.
  const defaultTab = carbon.favoriteRows.length > 0 || favoritesLoading ? "favorites" : allModelsTab ?? "favorites"
  const activeTabId = selectedTab !== null && (selectedTab === "favorites" || carbon.providerTabs.some(tab => tab.familyId === selectedTab))
    ? selectedTab
    : defaultTab
  // An open menu keeps the tab it shows (PICKER-24n 0002, d18): models that arrive
  // after New task must not swap a provider tab for Favorites under the pointer.
  useEffect(() => {
    if (!input.open) return
    if (selectedTab === null && !favoritesLoading && defaultTab !== "favorites") {
      provisionalTabRef.current = carbon.activeFamilyId === null
      setSelectedTab(defaultTab)
    } else if (provisionalTabRef.current && carbon.activeFamilyId !== null) {
      provisionalTabRef.current = false
      setSelectedTab(carbon.activeFamilyId)
    }
  }, [input.open, selectedTab, favoritesLoading, defaultTab, carbon.activeFamilyId])
  const searching = query.trim().length > 0
  const searchResults = useMemo(() => searching ? filterCodevalancheStudioCarbonSearchRows(carbon.allRows, query) : [], [carbon.allRows, query, searching])
  const activeProviderTab = activeTabId === "favorites" ? null : carbon.providerTabs.find(tab => tab.familyId === activeTabId) ?? null
  const hasMenuItems = searching ? searchResults.length > 0 : activeProviderTab
    ? activeProviderTab.sections.length > 0 || activeProviderTab.unavailableRows.length > 0
    : Boolean(autoModel || carbon.currentNonFavoriteRow || carbon.favoriteRows.length)
  const railTabIds = useMemo(() => ["favorites", ...carbon.providerTabs.map(tab => tab.familyId)], [carbon.providerTabs])

  useEffect(() => {
    if (!input.open) {
      setQuery("")
      setSelectedTab(null)
      provisionalTabRef.current = false
      setFavoriteLimitNotice(false)
      input.onViewChange("root")
    }
  }, [input.open])

  // The checked row is in view when the menu opens and when its tab is shown.
  useEffect(() => {
    if (!input.open || !anchor || searching) return
    modelListRef.current?.querySelector<HTMLElement>("[data-codevalanche-model-picker-item='true'][aria-checked='true']")?.scrollIntoView?.({ block: "nearest" })
  }, [input.open, anchor, activeTabId, searching])

  /**
   * Where focus lands when the menu opens: the checked row, else the first.
   * Never the search field (owner, 10 Oct 2026); typing still reaches it.
   */
  const landedFocusRef = useRef(false)
  useEffect(() => {
    if (!input.open) {
      landedFocusRef.current = false
      return
    }
    if (!anchor || landedFocusRef.current) return
    const list = modelListRef.current
    const focusTarget = list?.querySelector<HTMLElement>("[data-codevalanche-model-picker-item='true'][aria-checked='true']:not([disabled])")
      ?? list?.querySelector<HTMLElement>("[data-codevalanche-model-picker-item='true']:not([disabled])")
    if (!focusTarget) return
    landedFocusRef.current = true
    focusTarget.focus()
  }, [input.open, anchor, activeTabId, carbon])

  useEffect(() => {
    if (input.open) {
      wasOpenRef.current = true
      return
    }
    if (!wasOpenRef.current) return
    wasOpenRef.current = false
    // After Escape/selection focus falls to <body>: give it back to the trigger.
    const active = document.activeElement
    if (active === null || active === document.body) triggerRef.current?.focus()
  }, [input.open])

  // The CLOSED trigger names the model and nothing else (owner, 12 Oct 2026),
  // plus the account when the provider has two or more (FAVCONT-24n).
  const selectedModelBrandDriverId = input.selectedModel ? getCodevalancheStudioModelBrandDriverId(input.selectedModel)
    : getCodevalancheStudioShownModelBrandDriverId({ modelId: input.selectedModelId, label: input.selectedModelTriggerShortLabel })
  const selectedModelDriverId = input.selectedModel ? getCodevalancheStudioModelDriverId(input.selectedModel) : null
  const selectedModelLimitFlag = selectedModelDriverId ? input.providerLimitFlags?.[selectedModelDriverId] ?? null : null
  const selectedModelLimitSuffix = selectedModelLimitFlag ? ` · ${studioT("studio.core.limitReached")}` : ""
  const selectModelLabel = studioT("studio.core.selectAiModel")
  const selectedAccountLabel = resolveCodevalancheStudioModelChosenAccountLabel(input.selectedModel)
  const selectedAccountSuffix = selectedAccountLabel ? ` · ${selectedAccountLabel}` : ""
  const selectedModelAriaLabel = input.status === "loading" || !input.selectedModel
    ? `${selectModelLabel}: ${input.triggerLabel}`
    : `${selectModelLabel}: ${input.selectedModelShortLabel}${selectedAccountSuffix}${selectedModelLimitSuffix}`
  const selectedModelTriggerTitle = input.status === "loading" || !input.selectedModel
    ? input.triggerTitle
    : `${input.selectedModelShortLabel}${selectedAccountSuffix}${selectedModelLimitSuffix}. ${input.triggerTitle}`

  function handlePointerSelect(event: ReactPointerEvent<HTMLElement>, action: () => void) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    action()
  }

  function handleClickSelect(event: ReactMouseEvent<HTMLElement>, action: () => void) {
    event.preventDefault()
    event.stopPropagation()
    // A pointer press already chose on pointerdown; only a keyboard "click" chooses here.
    if (event.detail === 0) action()
  }

  function selectModelAndClose(modelId: string) {
    input.onSelectModelId(modelId)
    noteCodevalancheModelPickerClose("select")
    input.onOpenChange(false)
  }

  function selectCarbonRow(row: CarbonPickerModelRow) {
    if (row.configuredRow) {
      input.onSelectRunModelChoice?.(structuredClone(row.configuredRow.choice), row.configuredRow.modelId)
      noteCodevalancheModelPickerClose("select")
      input.onOpenChange(false)
      return
    }
    if (row.selectionPayload) selectModelAndClose(row.selectionPayload)
  }

  async function toggleFavorite(row: CarbonPickerModelRow) {
    if (!input.onToggleFavorite || !row.favoriteTarget) return
    const result = await input.onToggleFavorite({ slotId: row.favoriteSlotId, target: row.favoriteTarget })
    setFavoriteLimitNotice(result === "limit_reached")
  }

  function showTab(tabId: string) {
    // The all-models tab, shown while the chat's model has no family yet, is not a choice of a provider.
    provisionalTabRef.current = tabId === allModelsTab && carbon.activeFamilyId === null
    setSelectedTab(tabId)
    setQuery("")
    setFavoriteLimitNotice(false)
  }

  function moveRovingFocus(event: ReactKeyboardEvent<HTMLDivElement>): boolean {
    const intent = resolveCodevalancheModelPickerKeyboardIntent(event.key)
    if (!intent) return false
    // Home/End inside the search field keep native caret movement.
    if (event.target instanceof HTMLInputElement && (intent === "first" || intent === "last")) return false
    const items = Array.from(modelListRef.current?.querySelectorAll<HTMLElement>("[data-codevalanche-model-picker-item='true']") ?? [])
      .filter((item) => !item.hasAttribute("disabled"))
    const currentIndex = items.findIndex((item) => item === document.activeElement)
    const nextIndex = resolveCodevalancheModelPickerNextFocusIndex({ intent, currentIndex, itemCount: items.length })
    if (nextIndex === null) return false
    event.preventDefault()
    event.stopPropagation()
    items[nextIndex]?.focus()
    return true
  }

  function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.target instanceof HTMLElement && event.target.getAttribute("role") === "tab") {
      // Up and down move between the rail's tabs; Enter or Space shows one.
      const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role='tab']"))
      const index = tabs.indexOf(event.target)
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
      if (step !== 0 && index >= 0) {
        event.preventDefault()
        event.stopPropagation()
        tabs[(index + step + tabs.length) % tabs.length]?.focus()
        return
      }
    } else if (moveRovingFocus(event)) return
    const inTextField = event.target instanceof HTMLInputElement
    // ArrowLeft / ArrowRight from a row show the previous / next tab.
    if (!inTextField && !searching && (event.key === "ArrowLeft" || event.key === "ArrowRight") && railTabIds.length > 1) {
      const step = (event.key === "ArrowRight") === ((anchor?.direction ?? "ltr") === "ltr") ? 1 : -1
      const current = Math.max(0, railTabIds.indexOf(activeTabId))
      const next = railTabIds[(current + step + railTabIds.length) % railTabIds.length]
      if (next) {
        event.preventDefault()
        event.stopPropagation()
        showTab(next)
        landedFocusRef.current = false
        return
      }
    }
    // The first printable character typed anywhere in the menu starts a search.
    const typed = resolveCodevalancheModelPickerTypeaheadCharacter({
      key: event.key,
      inTextField,
      isComposing: event.nativeEvent.isComposing,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
    })
    if (typed !== null && searchInputRef.current) {
      event.preventDefault()
      event.stopPropagation()
      setQuery((current) => current + typed)
      searchInputRef.current.focus()
    }
  }

  /**
   * What the harness that runs this row says about itself (Q79, minimum CLI
   * version): a row of a model two harnesses can run is that harness's row,
   * so its own harness is asked; a one-harness model asks its only one.
   */
  function harnessAvailabilityOf(row: CarbonPickerModelRow) {
    if (!row.option) return null
    const choices = listCodevalancheStudioModelHarnessChoices(row.option)
    const harnessId = choices.length > 1 ? row.favoriteTarget?.harnessId ?? null : choices.length === 1 ? choices[0]?.harnessId ?? null : null
    if (!harnessId) return null
    const chip = describeCodevalancheStudioHarnessAvailability(input.harnessAvailability ?? null, harnessId,
      { id: row.option.id, label: row.option.label, driverId: getCodevalancheStudioModelDriverId(row.option) },
    )
    return chip ? { harnessId, chip, perHarness: choices.length > 1 } : null
  }

  function versionShortfallOf(row: CarbonPickerModelRow) {
    const availability = harnessAvailabilityOf(row)
    if (!availability || (row.option?.isLocalOfflineCapable && !availability.perHarness)) return null
    return availability.chip.shortfall ? availability.chip : null
  }

  function renderStar(row: CarbonPickerModelRow) {
    if (!input.onToggleFavorite || !row.favoriteTarget) return null
    const starred = row.favoriteSlotId !== null
    const label = studioT(starred ? "studio.modelPicker.carbon.star.remove" : "studio.modelPicker.carbon.star.add", { model: row.label })
    return (
      <Button variant="native" size="unstyled" type="button" role="menuitemcheckbox" aria-checked={starred} aria-label={label} title={label}
        data-testid={`codevalanche-model-picker-star-${sanitizeCodevalancheModelPickerTestId(row.key)}`}
        onPointerDown={(event) => handlePointerSelect(event, () => void toggleFavorite(row))}
        onClick={(event) => handleClickSelect(event, () => void toggleFavorite(row))}
        className={`${PICKER_STAR_CLASS} ${starred ? "" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}`}>
        <Star aria-hidden="true" className={`size-[var(--cv-icon)] ${starred ? "fill-[var(--ui-warning)] text-[var(--ui-warning)]" : ""}`} />
      </Button>
    )
  }

  /**
   * One model, one line: its mark where providers mix (Favorites, Current,
   * search), its name, then what the line has room for. Its account and how it
   * is paid for are the tooltip, and the section heading on a provider tab.
   */
  function renderRow(row: CarbonPickerModelRow, mixed: boolean) {
    const shortfall = versionShortfallOf(row)
    const harness = harnessAvailabilityOf(row)
    const harnessNote = harness?.perHarness && !shortfall ? harness.chip : null
    const source = carbonAccountWithAuth(row.accountName, describeCarbonPickerAuthKind(row.authKind))
    const meta = mixed ? source : row.contextWindowLabel
    const rowTestId = sanitizeCodevalancheModelPickerTestId(row.key)
    return (
      <div key={row.key} role="presentation" data-codevalanche-model-picker-row="true" className={`${PICKER_ROW_CLASS} ${row.isActive ? PICKER_ROW_ACTIVE_CLASS : ""}`}>
        <Button variant="native" size="unstyled" type="button" role="menuitemradio" aria-checked={row.isActive}
          data-favorite-slot={row.favoriteSlotId ?? undefined}
          data-configured-connection={row.configuredRow?.connectionId}
          data-configured-model={row.configuredRow?.modelId}
          data-native-automatic={row.isAutomatic ? "true" : undefined}
          data-codevalanche-model-picker-item="true"
          data-testid={row.testId}
          title={shortfall ? `${source}. ${studioT(shortfall.title.key, shortfall.title.values)}`
            : harnessNote ? `${source}. ${studioT(harnessNote.label.key, harnessNote.label.values)}. ${studioT(harnessNote.title.key, harnessNote.title.values)}` : source}
          onPointerDown={(event) => handlePointerSelect(event, () => selectCarbonRow(row))}
          onClick={(event) => handleClickSelect(event, () => selectCarbonRow(row))}
          className="flex min-h-[var(--cv-control-md)] min-w-0 flex-1 items-center gap-2 rounded-[var(--cv-radius-control)] text-start outline-none focus-visible:outline-none focus-visible:ring-0 focus-visible:ring-offset-0">
          {mixed ? <ProviderIcon provider={row.brandDriverId} className="size-[var(--cv-icon)] shrink-0" fallback={<Zap className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-muted)]" />} /> : null}
          <span className={`min-w-0 shrink truncate ${row.isActive ? PICKER_ACTIVE_TEXT_CLASS : "font-medium"}`}>{row.label}</span>
          {row.isActive ? <Check aria-hidden="true" className={PICKER_CHECK_CLASS} /> : null}
          {!row.isActive && row.isDefault ? <span className={PICKER_BADGE_CLASS}>{studioT("studio.permission.defaultBadge")}</span> : null}
          {row.isAccountUnavailable ? <span title={studioT("studio.core.accountUnavailableTitle")}
            data-testid={`codevalanche-model-picker-account-unavailable-${rowTestId}`}
            className="shrink-0 truncate text-platform-caption font-medium text-[var(--ui-danger)]">{studioT("studio.core.accountUnavailable")}</span> : null}
          {shortfall ? <span className="min-w-0 truncate text-platform-caption font-medium text-[var(--ui-danger)]"
            data-testid={`codevalanche-model-picker-harness-shortfall-${rowTestId}`}>
            {studioT(shortfall.label.key, shortfall.label.values)}
            <span className="sr-only"> {studioT(shortfall.title.key, shortfall.title.values)}</span>
          </span> : meta ? <span className="ms-auto min-w-0 flex-1 basis-0 truncate text-end text-platform-caption text-[var(--ui-text-muted)]">{meta}</span> : null}
          {harnessNote ? <span className="sr-only" data-testid={`codevalanche-model-picker-harness-availability-${sanitizeCodevalancheModelPickerTestId(harness!.harnessId)}`}>
            {studioT(harnessNote.label.key, harnessNote.label.values)}</span> : null}
          {row.limitReached ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-[var(--ui-danger)]" /> : null}
          {row.limitReached ? <span className="sr-only">{studioT("studio.core.limitReached")}</span> : null}
        </Button>
        {renderStar(row)}
      </div>
    )
  }

  function renderAccountSection(section: CarbonPickerAccountSection, index: number) {
    // A static heading, never a fold (owner: no accordions).
    return (
      <div key={section.key} role="group" aria-label={section.accountName} className={index > 0 ? "mt-1 border-t border-[var(--ui-border-subtle)] pt-1" : ""}>
        <div data-testid={`codevalanche-model-picker-account-header-${sanitizeCodevalancheModelPickerTestId(section.key)}`}
          title={section.accountDetail ? `${section.accountName} · ${section.accountDetail}` : section.accountName} className={PICKER_HEADING_CLASS}>
          <span className="min-w-0 flex-1 truncate text-[var(--ui-text-secondary)]">{section.accountName}</span>
          {section.limitReached ? <span className="min-w-0 truncate text-[var(--ui-danger)]">{section.limitResetText ?? studioT("studio.core.limitReached")}</span> : null}
          {carbonAccountWithAuth(section.accountName, describeCarbonPickerAuthKind(section.authKind)) === section.accountName ? null : <span className={PICKER_BADGE_CLASS}>{describeCarbonPickerAuthKind(section.authKind)}</span>}
        </div>
        {section.rows.map(row => renderRow(row, false))}
      </div>
    )
  }

  function renderUnavailable(item: CarbonPickerUnavailableRow) {
    const modelTestId = sanitizeCodevalancheModelPickerTestId(item.model.id)
    const apiCatalogOnly = getCodevalancheStudioModelDriverId(item.model) === "openai" && item.reason.message.key === "studio.composer.modelReason.noNativeHarness"
    const reasonText = apiCatalogOnly ? studioT("studio.composer.modelReason.apiModelNotInHarness" as never) : studioT(item.reason.message.key, item.reason.message.values)
    return (
      <Button variant="native" size="unstyled" key={item.key} type="button" role="menuitem" disabled
        data-codevalanche-model-picker-item="true" data-codevalanche-model-picker-unavailable="true" data-codevalanche-model-picker-row="true"
        data-testid={`codevalanche-model-picker-unavailable-${modelTestId}`}
        title={item.reason.detail ? `${reasonText} ${item.reason.detail}` : reasonText}
        className="flex min-h-[var(--cv-control-md)] w-full min-w-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-start text-platform-caption text-[var(--ui-text-placeholder)]">
        <span className="min-w-0 shrink truncate font-medium">{formatCarbonPickerModelName(item.model.label)}</span>
        <span className="shrink-0 text-[var(--ui-text-muted)]" data-testid={`codevalanche-model-picker-source-${modelTestId}`}>{getCodevalancheStudioModelSourceLabel(item.model)}</span>
        {!item.model.isLocalOfflineCapable ? <span className={`min-w-0 truncate ${apiCatalogOnly ? "text-[var(--ui-text-muted)]" : "font-medium text-[var(--ui-danger)]"}`}
          data-testid={`codevalanche-model-picker-unavailable-reason-${modelTestId}`}>{reasonText}</span> : null}
      </Button>
    )
  }

  function renderCatalogNotes(notes: readonly CodevalancheProviderCatalogRow[]) {
    // Provider catalog states are notes so the list can be read; none is a menu item.
    return notes.length ? <div role="presentation" className="mb-1 border-b border-[var(--ui-border-subtle)] pb-1">
      {notes.map(row => <p key={`provider-catalog-${row.providerId}`} className={`${PICKER_HEADING_CLASS} truncate`}
        data-testid={`codevalanche-model-picker-provider-catalog-${sanitizeCodevalancheModelPickerTestId(row.providerId)}`}>{studioT(row.messageKey, { provider: row.label })}</p>)}
    </div> : null
  }

  function renderNothingToRun() {
    if (input.loadFailed) return (
      <div className="px-2 py-2" data-testid="codevalanche-model-picker-load-failed">
        <p className="text-platform-caption text-[var(--ui-text-secondary)]">{studioT("studio.composer.modelPicker.loadFailedBody")}</p>
        {input.onRetryLoad ? <Button variant="native" size="unstyled" type="button" role="menuitem" data-codevalanche-model-picker-item="true"
          data-testid="codevalanche-model-picker-retry" onClick={() => input.onRetryLoad?.()}
          className={`mt-2 ${PICKER_MENU_ITEM_CLASS} justify-center border border-[var(--ui-border-subtle)] font-medium text-[var(--ui-text-primary)]`}>
          {studioT("studio.core.retry")}
        </Button> : null}
      </div>
    )
    // The menu stays open while its list reloads (PICKER-24n): say so, never the
    // "connect a provider" routes for a list that is only refilling.
    if (input.status === "loading") return <p role="status" className={PICKER_NOTE_CLASS}>{studioT("studio.composer.modelPicker.loadingTitle")}</p>
    return (
      <div className="px-1 py-1">
        <CodevalancheChatModelEmptyStateRoutes workspaceId={input.workspaceId} conversationId={input.conversationId}
          onNavigate={(section) => window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, { detail: { section } }))} />
      </div>
    )
  }

  function renderFavoritesTab() {
    return <>
      {autoModel ? <div role="presentation" className="mb-1 border-b border-[var(--ui-border-subtle)] pb-1">
        <Button variant="native" size="unstyled" type="button" role="menuitemradio" aria-checked={autoModel.id === input.selectedModelId} data-codevalanche-model-picker-item="true"
          onPointerDown={(event) => handlePointerSelect(event, () => selectModelAndClose(autoModel.id))}
          onClick={(event) => handleClickSelect(event, () => selectModelAndClose(autoModel.id))}
          className={`${PICKER_MENU_ITEM_CLASS} ${autoModel.id === input.selectedModelId ? PICKER_ACTIVE_TEXT_CLASS : ""}`}>
          <span className="truncate font-medium">{studioT("studio.core.auto")}</span>
          <CodevalancheStudioModelPickerAutoToggle checked={autoModel.id === input.selectedModelId} direction={anchor?.direction ?? "ltr"}
            className={autoModel.id === input.selectedModelId ? "bg-[var(--ui-success)]" : PICKER_TOGGLE_IDLE_CLASS} />
        </Button>
      </div> : null}
      {carbon.currentNonFavoriteRow ? <div role="group" aria-label={studioT("studio.modelPicker.carbon.current")} className="mb-1 border-b border-[var(--ui-border-subtle)] pb-1" data-testid="codevalanche-model-picker-current-section">
        <div className={PICKER_HEADING_CLASS}>{studioT("studio.modelPicker.carbon.current")}</div>
        {renderRow(carbon.currentNonFavoriteRow, true)}
      </div> : null}
      <div role="group" aria-label={studioT("studio.modelPicker.carbon.favorites")}>
        <div className={PICKER_HEADING_CLASS}>{studioT("studio.modelPicker.carbon.favorites")}</div>
        {favoritesLoading ? <p role="status" className={PICKER_NOTE_CLASS}>{studioT("studio.favorites.loading")}</p>
          : carbon.favoriteRows.length === 0 ? <p className={PICKER_NOTE_CLASS} data-testid="codevalanche-model-picker-no-favorites">{studioT("studio.modelPicker.carbon.noFavorites")}</p>
          : carbon.favoriteRows.map(row => renderRow(row, true))}
      </div>
    </>
  }

  function renderProviderTab(tab: CarbonPickerProviderTab) {
    return <>
      {renderCatalogNotes(tab.catalogNotices)}
      {tab.sections.map(renderAccountSection)}
      {tab.unavailableRows.length ? <div role="group" aria-label={studioT("studio.favorites.unavailable")} className="mt-1 border-t border-[var(--ui-border-subtle)] pt-1">
        <div className={PICKER_HEADING_CLASS}>{studioT("studio.favorites.unavailable")}</div>
        {tab.unavailableRows.map(renderUnavailable)}
      </div> : null}
    </>
  }

  const fixedMenuHeight = anchor ? Math.min(CHAT_MODEL_PICKER_FIXED_HEIGHT_PX, anchor.maxHeight) : CHAT_MODEL_PICKER_FIXED_HEIGHT_PX
  const favoritesLabel = studioT("studio.modelPicker.carbon.favorites")

  return (
    <div ref={input.containerRef} className="relative min-w-0">
      <Button variant="native" size="unstyled"
        ref={triggerRef}
        data-codevalanche-model-picker-trigger={coordinator ? "true" : undefined}
        type="button"
        onPointerDown={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (input.open) noteCodevalancheModelPickerClose("trigger")
          input.onOpenChange((previous) => !previous)
        }}
        onClick={(event) => {
          if (event.detail === 0) {
            if (input.open) noteCodevalancheModelPickerClose("trigger")
            input.onOpenChange((previous) => !previous)
          }
        }}
        disabled={input.disabled}
        aria-busy={browserRemote && input.status === "loading" || undefined}
        data-browser-model-read={browserRemote ? input.status === "loading" ? "pending" : "settled" : undefined}
        aria-haspopup="dialog"
        aria-expanded={input.open}
        data-model-picker-closed-by={input.open ? undefined : readCodevalancheModelPickerCloseReason() ?? undefined}
        data-testid={PLAYLIST_TEST_IDS.modelTrigger}
        aria-label={input.statusDetail ? `${selectedModelAriaLabel}. ${input.statusDetail}` : selectedModelAriaLabel}
        title={selectedModelTriggerTitle}
        className="inline-flex h-[var(--cv-control-md)] w-auto min-w-0 max-w-full items-center gap-1 rounded-[var(--cv-radius-control)] bg-transparent px-2 text-platform-caption text-[var(--ui-text-secondary)] transition ui-hover-surface disabled:cursor-not-allowed disabled:text-[var(--ui-text-placeholder)] aria-expanded:bg-[var(--ui-bg-surface-hover)]"
      >
        <ProviderIcon provider={input.status === "loading" ? null : selectedModelBrandDriverId} tone="header"
          fallback={<Zap className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-muted)]" />} />
        {(input.status === "loading" && !hasBrowserModelName) || !input.selectedModel ? (
          <span className="min-w-0 truncate font-medium">{input.triggerLabel}</span>
        ) : (
          <span className="inline-flex min-w-0 items-center whitespace-nowrap">
            <span className={`${PICKER_ACTIVE_TEXT_CLASS} truncate`}>{selectedModelChipLabel}</span>
            {selectedAccountLabel ? <span className="ms-1 min-w-0 truncate text-[var(--ui-text-muted)]">· {selectedAccountLabel}</span> : null}
          </span>
        )}
        {selectedModelLimitFlag ? <span aria-hidden="true" data-testid="codevalanche-model-picker-limit-dot" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--codevalanche-danger)]" /> : null}
        <ChevronDown className={`size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-muted)] transition-transform ${input.open ? "rotate-180" : ""}`} />
      </Button>

      {input.open && anchor && typeof document !== "undefined" ? createPortal(
        <FullscreenLayer data-codevalanche-model-picker-overlay="true" className="z-30 pointer-events-none">
          <DialogSurface onClose={() => { noteCodevalancheModelPickerClose("surface-dismiss"); input.onOpenChange(false) }} modal={false}
            onEscapeKeyDown={(event) => {
              // One Escape clears a search, the next leaves the menu.
              if (!query.trim()) return
              event.preventDefault()
              event.stopPropagation()
              setQuery("")
              searchInputRef.current?.focus()
            }}><div
            aria-label={selectModelLabel}
            dir={anchor.direction}
            onKeyDown={handleMenuKeyDown}
            className={PICKER_SURFACE_CLASS}
            data-testid="codevalanche-model-picker-menu"
            style={{
              left: `${anchor.rootLeft}px`,
              top: `${anchor.top}px`,
              transform: anchor.placement === "top" ? "translateY(-100%)" : "none",
              width: `${CHAT_MODEL_PICKER_ROOT_WIDTH_PX}px`,
              height: nothingToRun ? undefined : `${fixedMenuHeight}px`,
              maxHeight: `${anchor.maxHeight}px`,
            }}
          >
            {nothingToRun ? <div role="menu" aria-label={selectModelLabel} className="flex w-full flex-col p-1">
              <div ref={modelListRef} role="presentation" data-testid="codevalanche-model-picker-list">{renderNothingToRun()}</div>
            </div> : <>
              <div role="tablist" aria-orientation="vertical" aria-label={selectModelLabel} className={PICKER_RAIL_CLASS}>
                <Button variant="native" size="unstyled" type="button" role="tab" aria-selected={!searching && activeTabId === "favorites"} aria-label={favoritesLabel}
                  title={`${favoritesLabel} (${carbon.favoriteRows.length}/${CODEVALANCHE_MODEL_FAVORITES_MAX})`}
                  data-testid="codevalanche-model-picker-tab-favorites" onClick={() => showTab("favorites")}
                  className={`${PICKER_RAIL_TAB_CLASS} ${!searching && activeTabId === "favorites" ? PICKER_RAIL_TAB_ACTIVE_CLASS : ""}`}>
                  <Star aria-hidden="true" className="size-[var(--cv-icon)] fill-[var(--ui-warning)] text-[var(--ui-warning)]" />
                </Button>
                {carbon.providerTabs.map(tab => {
                  const selected = !searching && activeTabId === tab.familyId
                  return (
                    <Button variant="native" size="unstyled" key={tab.familyId} type="button" role="tab" aria-selected={selected} aria-label={tab.label} title={tab.label}
                      // The chat's own family's tab is "all models": the journeys find it by this id.
                      data-testid={tab.familyId === allModelsTab ? PLAYLIST_TEST_IDS.allModels : `codevalanche-model-picker-tab-${sanitizeCodevalancheModelPickerTestId(tab.familyId)}`}
                      data-codevalanche-model-picker-family={tab.familyId}
                      onClick={() => showTab(tab.familyId)}
                      className={`${PICKER_RAIL_TAB_CLASS} ${selected ? PICKER_RAIL_TAB_ACTIVE_CLASS : ""}`}>
                      <ProviderIcon provider={tab.iconDriverId} agentId={tab.iconAgentId} className="size-[var(--cv-icon)]" fallback={<Zap className="size-[var(--cv-icon)] text-[var(--ui-text-muted)]" />} />
                      {!selected && tab.hasLimitReached ? <span aria-hidden="true" className="absolute bottom-1 end-1 size-1 rounded-full bg-[var(--ui-danger)]" />
                        : !selected && tab.hasActiveModel ? <span aria-hidden="true" className="absolute bottom-1 end-1 size-1 rounded-full bg-[var(--ui-text-primary)]" /> : null}
                    </Button>
                  )
                })}
              </div>
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="shrink-0 border-b border-[var(--ui-border-subtle)] p-1">
                  <SearchField size="sm" ref={searchInputRef} data-testid="codevalanche-model-picker-search" value={query} onValueChange={setQuery}
                    onKeyDown={(event) => {
                      // Q23: Enter picks the first result of the search.
                      if (event.key !== "Enter" || event.nativeEvent.isComposing || !query.trim() || !searchResults[0]) return
                      event.preventDefault()
                      event.stopPropagation()
                      selectCarbonRow(searchResults[0])
                    }}
                    placeholder={studioT("studio.core.searchModels")} aria-label={studioT("studio.core.searchModels")} clearLabel={studioT("studio.favorites.clearSearch")} />
                </div>
                {favoriteLimitNotice ? <p role="status" data-testid="codevalanche-model-picker-favorites-limit"
                  className="shrink-0 border-b border-[var(--ui-border-subtle)] px-2 py-1 text-platform-caption font-medium text-[var(--ui-warning)]">
                  {studioT("studio.modelPicker.carbon.favoritesFull", { max: CODEVALANCHE_MODEL_FAVORITES_MAX })}
                </p> : null}
                <div ref={modelListRef} role={hasMenuItems ? "menu" : undefined} aria-label={hasMenuItems ? selectModelLabel : undefined}
                  className={PICKER_LIST_CLASS} data-testid="codevalanche-model-picker-list">
                  {searching ? (searchResults.length ? searchResults.map(row => renderRow(row, true))
                    : <p className={PICKER_NOTE_CLASS}>{studioT("studio.core.noModelsFound")}</p>)
                    : activeProviderTab ? renderProviderTab(activeProviderTab)
                    : <>{renderCatalogNotes(providerCatalogRows)}{renderFavoritesTab()}</>}
                </div>
              </div>
            </>}
          </div></DialogSurface>
        </FullscreenLayer>,
        document.body,
      ) : null}
    </div>
  )
}
