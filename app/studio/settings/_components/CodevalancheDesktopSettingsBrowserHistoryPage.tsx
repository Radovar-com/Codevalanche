"use client"

import { CARD_INSET_CLASS } from "@/lib/ui/surface-styles"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, Earth as Globe2, Ellipsis as MoreHorizontal, Trash2 } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { SearchField } from "@/components/ui/search-field"
import { SegmentedControl } from "@/components/ui/segmented-control"
import type { CodevalancheDesktopBrowserHistoryEntry } from "@/lib/desktop/codevalancheDesktopBrowserDataStore.ts"
import {
  clearCodevalancheDesktopBrowserDataViaApi,
  fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi,
  removeCodevalancheDesktopBrowserHistoryEntryViaApi,
} from "@/lib/desktop/codevalancheDesktopBrowserDataClient.ts"
import {
  createCodevalancheSettingsMessage,
  formatCodevalancheSettingsDate,
  formatCodevalancheSettingsTime,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization.ts"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { cn } from "@/lib/utils"
import { forgetCodevalancheUserBrowserHistory } from "@/app/studio/_components/codevalancheStudioUserBrowserHistory.ts" // Audit N2
import {
  CODEVALANCHE_BROWSER_HISTORY_DAY_PAGE_SIZE,
  CODEVALANCHE_BROWSER_HISTORY_ORIGIN_FILTERS,
  buildCodevalancheBrowserHistoryDays,
  codevalancheBrowserHistoryEntryKey,
  isCodevalancheBrowserHistoryDayExpanded,
  isCodevalancheBrowserHistoryDaySelected,
  readCodevalancheBrowserHistorySelection,
  setCodevalancheBrowserHistoryDaySelection,
  sliceCodevalancheBrowserHistoryDay,
  toggleCodevalancheBrowserHistoryKey,
  type CodevalancheBrowserHistoryDay,
  type CodevalancheBrowserHistoryOriginFilter,
  type CodevalancheBrowserHistoryRow,
} from "@/app/studio/settings/_components/codevalancheDesktopBrowserHistoryModel.ts"

const CODEVALANCHE_BROWSER_HISTORY_PAGE_TEST_ID = "codevalanche-browser-history-page"

/** Owner taste (7 Oct 2026): a quiet gray focus ring, never the brand mint. */
const QUIET_FOCUS_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)] focus-visible:ring-offset-0"
const BACK_BUTTON_CLASS = "ui-hover-surface mt-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-2 text-platform-caption font-medium text-[var(--cv-fg-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]"
/** A day card is headed by its date, in the chosen language: "Sep 5, 2026". */
const DAY_HEADING_DATE_FORMAT = { month: "short", year: true } as const
/** Who opened the pages shown: one segment each, in this order. */
const ORIGIN_FILTER_LABEL_KEYS = {
  all: "settings.browser.historyFilterAll",
  agent: "settings.browser.historyFilterAgent",
  person: "settings.browser.historyFilterPerson",
} as const satisfies Record<CodevalancheBrowserHistoryOriginFilter, string>

/**
 * Settings ▸ Browser ▸ Browsing history (owner, 12 Oct 2026): its own page,
 * opened from one row on the Browser page and left with Back, the same way
 * About opens Release history.
 *
 * One search over the whole history, then the visits grouped by day: the
 * newest day open, older days closed, and each day a page of rows with
 * "Show more" behind it, so the list is never one endless column. Rows can be
 * selected for one removal; each row's own menu removes just that page.
 * "Clear" beside the group title is the page's only clear-all, and clears the
 * download list too, as it always has.
 *
 * What a row shows is what the store records (see the model): no favicon is
 * recorded, so none is drawn. Who opened each page is recorded (owner, 12 Oct
 * 2026): All / Agent / Person beside the search filters by it, and a page the
 * agent opened wears a small "Agent" mark.
 */
export function CodevalancheDesktopSettingsBrowserHistoryPage(input: {
  fetchImpl: typeof fetch | null
  onBack: () => void
}) {
  const fetchImpl = input.fetchImpl
  const [entries, setEntries] = useState<readonly CodevalancheDesktopBrowserHistoryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState("")
  const [origin, setOrigin] = useState<CodevalancheBrowserHistoryOriginFilter>("all")
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [toggledDayKeys, setToggledDayKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [shownByDay, setShownByDay] = useState<ReadonlyMap<string, number>>(() => new Map())
  // #209: Clear erases the history, the download list and the address bar's
  // copies for every project in one go, so it says so and asks first.
  const [operation, setOperation] = useState<"idle" | "removing" | "confirming-clear" | "clearing">("idle")
  const busy = operation === "removing" || operation === "clearing"
  const [notice, setNotice] = useState<CodevalancheSettingsMessage | null>(null)
  const [dataError, setDataError] = useState<CodevalancheSettingsMessage | null>(null)
  const latestRead = useRef(0)

  const refresh = useCallback(async () => {
    const request = ++latestRead.current
    if (!fetchImpl) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      // No limit: the store answers with all it keeps, so the search covers the whole history.
      const outcome = await fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi({}, fetchImpl)
      if (request !== latestRead.current) return
      if (outcome.ok) setEntries(outcome.entries)
      setDataError(outcome.ok ? null : createCodevalancheSettingsMessage("settings.browser.historyLoadFailed"))
    } catch {
      if (request === latestRead.current) setDataError(createCodevalancheSettingsMessage("settings.browser.historyLoadFailed"))
    } finally {
      if (request === latestRead.current) setLoading(false)
    }
  }, [fetchImpl])

  useEffect(() => {
    void refresh()
    return () => { latestRead.current++ }
  }, [refresh])

  const days = useMemo(() => buildCodevalancheBrowserHistoryDays(entries, { query, origin }), [entries, query, origin])
  const selectedEntries = useMemo(() => readCodevalancheBrowserHistorySelection(entries, selected), [entries, selected])
  const searching = query.trim().length > 0
  // A narrowed list (a search, or a filter other than All) opens every matching day.
  const narrowed = searching || origin !== "all"

  function changeQuery(next: string) {
    setQuery(next)
    // A new search starts every matching day open again.
    setToggledDayKeys(new Set())
  }

  function changeOrigin(next: CodevalancheBrowserHistoryOriginFilter) {
    setOrigin(next)
    setToggledDayKeys(new Set())
  }

  async function removeEntries(targets: readonly CodevalancheDesktopBrowserHistoryEntry[]) {
    if (!fetchImpl || targets.length === 0 || operation !== "idle") return
    setOperation("removing")
    const removed = new Set<string>()
    try {
      for (const entry of targets) {
        const ok = await removeCodevalancheDesktopBrowserHistoryEntryViaApi(
          { workspaceId: entry.workspaceId, url: entry.url },
          fetchImpl,
        )
        if (!ok) continue
        removed.add(codevalancheBrowserHistoryEntryKey(entry))
        forgetCodevalancheUserBrowserHistory({ workspaceId: entry.workspaceId, url: entry.url }) // Audit N2
      }
    } finally {
      setOperation("idle")
    }
    setNotice(removed.size === targets.length ? null : createCodevalancheSettingsMessage("settings.browser.clearDataFailed"))
    if (removed.size === 0) return
    setEntries((current) => current.filter((candidate) => !removed.has(codevalancheBrowserHistoryEntryKey(candidate))))
    setSelected((current) => new Set([...current].filter((key) => !removed.has(key))))
  }

  async function clearBrowsingData() {
    if (!fetchImpl || operation !== "confirming-clear") return
    setOperation("clearing")
    let ok = false
    try {
      ok = await clearCodevalancheDesktopBrowserDataViaApi({}, fetchImpl)
    } finally {
      setOperation("idle")
    }
    setNotice(createCodevalancheSettingsMessage(ok ? "settings.browser.clearDataDone" : "settings.browser.clearDataFailed"))
    // Audit N2: the Studio's own copies go too, or the address bar suggests it again.
    if (ok) forgetCodevalancheUserBrowserHistory({})
    if (ok) {
      setEntries([])
      setSelected(new Set())
      await refresh()
    }
  }

  return (
    <section
      className={SETTINGS_PAGE_CLASS}
      aria-labelledby="codevalanche-browser-history-title"
      data-testid={CODEVALANCHE_BROWSER_HISTORY_PAGE_TEST_ID}
    >
      <header className="flex items-start gap-3">
        <Button
          variant="native"
          size="unstyled"
          type="button"
          data-action="show-browser"
          data-testid="codevalanche-browser-history-back"
          aria-label={settingsT("settings.browser.backToBrowser")}
          onClick={input.onBack}
          className={BACK_BUTTON_CLASS}
        >
          {settingsT("common.back")}
        </Button>
        <h2 id="codevalanche-browser-history-title" className={SETTINGS_PAGE_TITLE_CLASS}>
          {settingsT("settings.browser.historyTitle")}
        </h2>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <SearchField
          value={query}
          onValueChange={changeQuery}
          placeholder={settingsT("settings.browser.historySearchPlaceholder")}
          aria-label={settingsT("settings.browser.historySearchPlaceholder")}
          clearLabel={settingsT("common.clearSearch")}
          className="min-w-[calc(var(--cv-u)*200)] flex-1"
          data-testid="codevalanche-browser-history-search"
        />
        <SegmentedControl
          role="radiogroup"
          ariaLabel={settingsT("settings.browser.historyFilterLabel")}
          value={origin}
          onValueChange={changeOrigin}
          options={CODEVALANCHE_BROWSER_HISTORY_ORIGIN_FILTERS.map((candidate) => ({
            value: candidate,
            label: settingsT(ORIGIN_FILTER_LABEL_KEYS[candidate]),
            testId: `codevalanche-browser-history-filter-${candidate}`,
          }))}
        />
      </div>

      <div className={SETTINGS_GROUP_CLASS}>
        <div className="flex items-center justify-between gap-3">
          <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.browser.historyAllTime")}</h3>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="codevalanche-browser-settings-clear-data"
            aria-label={settingsT("settings.browser.clearDataTitle")}
            title={settingsT("settings.browser.clearDataDescription")}
            disabled={!fetchImpl || busy}
            onClick={() => setOperation("confirming-clear")}
            className={QUIET_FOCUS_CLASS}
          >
            {settingsT("settings.browser.clearDataAction")}
          </Button>
        </div>

        {selectedEntries.length > 0 ? (
          <div
            data-testid="codevalanche-browser-history-selection"
            className={`flex items-center justify-between gap-3 px-4 py-2 ${CARD_INSET_CLASS}`}
          >
            <span className="text-platform-caption text-[var(--cv-fg-secondary)]">
              {settingsT("settings.browser.historySelectedCount", { count: selectedEntries.length })}
            </span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setSelected(new Set())} className={QUIET_FOCUS_CLASS}>
                {settingsT("settings.browser.historyClearSelection")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="codevalanche-browser-history-remove-selected"
                disabled={busy}
                onClick={() => void removeEntries(selectedEntries)}
                className={QUIET_FOCUS_CLASS}
              >
                {settingsT("settings.browser.historyRemoveSelected")}
              </Button>
            </div>
          </div>
        ) : null}

        {loading && entries.length === 0 ? (
          <div className={SETTINGS_CARD_CLASS}><LoadingState label={settingsT("settings.browser.readingData")} /></div>
        ) : !dataError && entries.length === 0 ? (
          <div className={SETTINGS_CARD_CLASS}><EmptyState message={settingsT("settings.browser.historyEmpty")} actionLabel={settingsT("common.retry")} onAction={() => void refresh()} /></div>
        ) : !dataError && days.length === 0 ? (
          <div className={SETTINGS_CARD_CLASS}><EmptyState message={settingsT(searching ? "settings.browser.historyNoMatches" : "settings.browser.historyFilterNoMatches")} actionLabel={settingsT("common.back")} onAction={() => { changeQuery(""); changeOrigin("all") }} /></div>
        ) : (
          <div className="space-y-3">
            {days.map((day, index) => (
              <BrowserHistoryDayCard
                key={day.dayKey}
                day={day}
                expanded={isCodevalancheBrowserHistoryDayExpanded({ index, dayKey: day.dayKey, searching: narrowed, toggledDayKeys })}
                shown={shownByDay.get(day.dayKey) ?? CODEVALANCHE_BROWSER_HISTORY_DAY_PAGE_SIZE}
                selected={selected}
                busy={busy}
                onToggleExpanded={() => setToggledDayKeys((current) => toggleCodevalancheBrowserHistoryKey(current, day.dayKey))}
                onSelectDay={(on) => setSelected((current) => setCodevalancheBrowserHistoryDaySelection(current, day, on))}
                onToggleRow={(key) => setSelected((current) => toggleCodevalancheBrowserHistoryKey(current, key))}
                onShowMore={() => setShownByDay((current) => new Map(current).set(
                  day.dayKey,
                  (current.get(day.dayKey) ?? CODEVALANCHE_BROWSER_HISTORY_DAY_PAGE_SIZE) + CODEVALANCHE_BROWSER_HISTORY_DAY_PAGE_SIZE,
                ))}
                onRemove={(entry) => void removeEntries([entry])}
              />
            ))}
          </div>
        )}

        {notice ? <p role="status" className="text-platform-caption text-[var(--cv-fg-muted)]">{translateCodevalancheSettingsMessage(notice)}</p> : null}
        {dataError ? <ErrorState message={translateCodevalancheSettingsMessage(dataError)} retryLabel={settingsT("common.retry")} onRetry={() => void refresh()} /> : null}
      </div>
      <ConfirmDialog
        open={operation === "confirming-clear" || operation === "clearing"}
        onOpenChange={open => { if (!open && operation === "confirming-clear") setOperation("idle") }}
        title={settingsT("settings.browser.clearDataConfirmTitle")}
        description={settingsT("settings.browser.clearDataConfirmBody")}
        confirmLabel={settingsT("settings.browser.clearDataConfirmAction")}
        cancelLabel={settingsT("common.cancel")}
        isPending={operation === "clearing"}
        onConfirm={() => void clearBrowsingData()}
        testId="codevalanche-browser-settings-clear-data-confirm"
      />
    </section>
  )
}

function BrowserHistoryDayCard(input: {
  day: CodevalancheBrowserHistoryDay
  expanded: boolean
  shown: number
  selected: ReadonlySet<string>
  busy: boolean
  onToggleExpanded: () => void
  onSelectDay: (on: boolean) => void
  onToggleRow: (key: string) => void
  onShowMore: () => void
  onRemove: (entry: CodevalancheDesktopBrowserHistoryEntry) => void
}) {
  const label = formatCodevalancheSettingsDate(input.day.latestVisitedAt, DAY_HEADING_DATE_FORMAT)
  const panelId = `codevalanche-browser-history-day-${input.day.dayKey}`
  const page = sliceCodevalancheBrowserHistoryDay(input.day, input.shown)
  const daySelected = isCodevalancheBrowserHistoryDaySelected(input.selected, input.day)
  return (
    <section className={SETTINGS_CARD_CLASS} data-testid="codevalanche-browser-history-day" data-day={input.day.dayKey}>
      <div className="flex items-center gap-3 px-4 py-2">
        <Checkbox
          aria-label={settingsT("settings.browser.historySelectDay", { date: label })}
          checked={daySelected}
          disabled={input.busy}
          onChange={() => input.onSelectDay(!daySelected)}
        />
        <Button
          variant="native"
          size="unstyled"
          type="button"
          aria-expanded={input.expanded}
          aria-controls={panelId}
          data-testid="codevalanche-browser-history-day-toggle"
          onClick={input.onToggleExpanded}
          className={cn("ui-hover-surface flex min-w-0 flex-1 items-center justify-between gap-3 rounded-[var(--cv-radius-control)] text-start", QUIET_FOCUS_CLASS)}
        >
          <span className={SETTINGS_ROW_LABEL_CLASS}>{label}</span>
          <ChevronDown aria-hidden className={cn("size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)] transition-transform", input.expanded && "rotate-180")} />
        </Button>
      </div>
      <div id={panelId} hidden={!input.expanded}>
        {input.expanded ? (
          <>
            <ul>
              {page.rows.map((row) => (
                <BrowserHistoryRowItem
                  key={row.key}
                  row={row}
                  selected={input.selected.has(row.key)}
                  busy={input.busy}
                  onToggle={() => input.onToggleRow(row.key)}
                  onRemove={() => input.onRemove(row.entry)}
                />
              ))}
            </ul>
            {page.hiddenCount > 0 ? (
              <div className="border-t border-[var(--cv-border-subtle)] px-3 py-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="codevalanche-browser-history-show-more"
                  onClick={input.onShowMore}
                  className={QUIET_FOCUS_CLASS}
                >
                  {settingsT("settings.browser.historyShowMore")}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  )
}

function BrowserHistoryRowItem(input: {
  row: CodevalancheBrowserHistoryRow
  selected: boolean
  busy: boolean
  onToggle: () => void
  onRemove: () => void
}) {
  const { row } = input
  return (
    <li
      data-testid="codevalanche-browser-settings-history-row"
      className="flex items-center gap-3 border-t border-[var(--cv-border-subtle)] px-4 py-2"
    >
      <Checkbox
        aria-label={settingsT("settings.browser.historySelectEntry", { title: row.title })}
        checked={input.selected}
        disabled={input.busy}
        onChange={input.onToggle}
      />
      {/* No favicon is recorded with a visit, so every page wears the same globe. */}
      <Globe2 aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="min-w-0 truncate text-platform-caption font-medium text-[var(--cv-fg)]" title={row.entry.url}>
          {row.title}
        </span>
        {row.host && row.host !== row.title ? (
          <span className="min-w-0 shrink-[2] truncate text-platform-caption text-[var(--cv-fg-muted)]">{row.host}</span>
        ) : null}
        {row.openedByAgent ? (
          <span
            data-testid="codevalanche-browser-history-agent-badge"
            title={settingsT("settings.browser.historyAgentBadgeTitle")}
            className="shrink-0 self-center rounded-[var(--cv-radius-pill)] border border-[var(--cv-border-subtle)] px-2 text-platform-caption text-[var(--cv-fg-muted)]"
          >
            {settingsT("settings.browser.historyAgentBadge")}
          </span>
        ) : null}
      </div>
      <time dateTime={row.entry.visitedAt} className="shrink-0 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
        {formatCodevalancheSettingsTime(row.entry.visitedAt)}
      </time>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={settingsT("settings.browser.historyRowMenu", { title: row.title })}
            data-testid="codevalanche-browser-history-row-menu"
            disabled={input.busy}
            className={cn("shrink-0", QUIET_FOCUS_CLASS)}
          >
            <MoreHorizontal aria-hidden className="size-[var(--cv-icon)]" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" onSelect={input.onRemove}>
            <Trash2 aria-hidden className="me-2 size-[var(--cv-icon)]" />
            {settingsT("settings.browser.historyRemoveAction")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}
