"use client"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { ChevronDown, ChevronRight } from "@/components/ui/icons"

import { ImportSourceLogo } from "./ImportSourceLogo"
import { ImportConversationSearch } from "./ImportConversationSearch"
import { Button } from "@/components/ui/button"
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID,
  CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_ZCODE_PREVIEW_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_T3_PREVIEW_ENDPOINT,
  buildCodevalancheDesktopChatgptExportRequest,
  buildCodevalancheDesktopImportSourceCardView,
  formatCodevalancheDesktopImportLastSync,
  formatCodevalancheDesktopImportRunOutcome,
  listCodevalancheDesktopImportHistoryRows,
  readImportOverview,
  readImportResponse,
  archiveImport,
  type ArchiveImportInput,
  normalizeCodevalancheDesktopImportAutosyncResponse,
  normalizeCodevalancheDesktopImportChatgptExportResponse,
  normalizeCodevalancheDesktopImportRunResponse,
  normalizeCodevalancheDesktopImportSourcesPayload,
  normalizeCodevalancheDesktopImportStatusPayload,
  type CodevalancheDesktopImportRunOutcome,
  type CodevalancheDesktopImportRunSummary,
  type CodevalancheDesktopImportSource,
  type CodevalancheDesktopImportSourceCardView,
  type CodevalancheDesktopImportStatus,
} from "./codevalancheDesktopImportSectionModel.ts"
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"

/** Sentinel for "an Import all run is in flight" in the busy-source slot. */
const ALL_SOURCES_RUNNING = "__all__"

type ImportResult = CodevalancheDesktopImportRunSummary | CodevalancheSettingsTranslationKey

/**
 * The Import settings section: pull conversations from other AI apps installed
 * on this PC (Claude Code, Codex, Cursor) or from a ChatGPT account export
 * into Codevalanche, keep them synced in the background, and read what past runs did.
 *
 * All wording and derivation lives in `codevalancheDesktopImportSectionModel.ts`;
 * this file only fetches, holds state, and renders the model's answers.
 */
export function CodevalancheDesktopImportSection(props: { canManage: boolean }) {
  const router = useRouter()
  const [sources, setSources] = useState<readonly CodevalancheDesktopImportSource[] | null>(null)
  const [status, setStatus] = useState<CodevalancheDesktopImportStatus | null>(null)
  const [{ sources: partialSources, history: partialHistory }, setPartial] = useState({ sources: false, history: false })
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<CodevalancheSettingsTranslationKey | null>(null)
  const [actionError, setActionError] = useState<CodevalancheSettingsTranslationKey | null>(null)
  const [autosyncBusy, setAutosyncBusy] = useState(false)
  const [runningSourceId, setRunningSourceId] = useState<string | null>(null)
  const [runOutcomes, setRunOutcomes] = useState<Readonly<Record<string, ImportResult>>>({})
  const [chatgptPath, setChatgptPath] = useState("")
  const [chatgptBusy, setChatgptBusy] = useState(false)
  const [chatgptResult, setChatgptOutcome] = useState<ImportResult | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)

  const statusRead = useRef(0)
  const sourcesRead = useRef(0)
  const loadStatus = useCallback(async (): Promise<CodevalancheSettingsTranslationKey | null> => {
    const request = ++statusRead.current
    try {
      const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT, { cache: "no-store" })
      const snapshot = await readImportOverview(response, "ImportStatus")
      if (request !== statusRead.current) return null
      const normalized = normalizeCodevalancheDesktopImportStatusPayload(snapshot?.data)
      if (!snapshot || !normalized.ok) return "settings.import.codevalancheCouldNotReadTheImportStatus"
      setPartial(partial => ({ ...partial, history: !snapshot.complete }))
      setStatus(normalized.status)
      return null
    } catch {
      return "settings.import.codevalancheCouldNotReadTheImportStatus"
    }
  }, [])

  const loadSources = useCallback(async (): Promise<CodevalancheSettingsTranslationKey | null> => {
    const request = ++sourcesRead.current
    try {
      const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT, { cache: "no-store" })
      const snapshot = await readImportOverview(response, "ImportSources")
      if (request !== sourcesRead.current) return null
      const normalized = normalizeCodevalancheDesktopImportSourcesPayload(snapshot?.data)
      if (!snapshot || !normalized.ok) return "settings.import.codevalancheCouldNotReadWhichAppsCanBe"
      setPartial(partial => ({ ...partial, sources: !snapshot.complete }))
      setSources(normalized.sources)
      return null
    } catch {
      return "settings.import.codevalancheCouldNotReadWhichAppsCanBe"
    }
  }, [])

  const [retryKey, setRetryKey] = useState(0)
  useEffect(() => {
    let active = true
    void (async () => {
      const [sourcesError, statusError] = await Promise.all([loadSources(), loadStatus()])
      if (!active) return
      setLoadError(sourcesError ?? statusError)
      setIsLoading(false)
    })()
    return () => {
      active = false
      statusRead.current++
      sourcesRead.current++
    }
  }, [loadSources, loadStatus, retryKey])

  // Settings rerenders on language changes. Retain the successful counts or
  // a refusal key until then, without storing service diagnostics.
  function displayResult(result?: ImportResult | null): CodevalancheDesktopImportRunOutcome | undefined {
    if (!result) return
    return typeof result === "string"
      ? { message: settingsT(result), isError: true }
      : formatCodevalancheDesktopImportRunOutcome(result)
  }
  function keepResult(run: CodevalancheDesktopImportRunSummary): ImportResult {
    if (!run.error) return run
    return run.sourceId === CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID
      ? "settings.import.theChatgptExportCouldNotBeImported"
      : "settings.import.theImportDidNotRun"
  }
  const chatgptOutcome = displayResult(chatgptResult)
  const now = Date.now()
  const disabled = !props.canManage
  const scanningCards = (sources ?? [])
    .filter((source) => source.sourceId !== CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID)
    .map((source) =>
      buildCodevalancheDesktopImportSourceCardView({
        source,
        lastSyncAt: status?.lastSyncBySource[source.sourceId] ?? null,
        now,
      }))
  const chatgptSource = (sources ?? []).find((source) => source.sourceId === CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID) ?? null
  const canAct = (card: CodevalancheDesktopImportSourceCardView) => card.canImport || !!card.canCheck
  const sourceRows = scanningCards.filter(card => !card.detectionOnly)
    .sort((a, b) => Number(canAct(b)) - Number(canAct(a)))
  const detectedOnly = scanningCards.filter(card => card.detectionOnly)
  const originals = scanningCards
    .filter(card => card.canImport && (card.sourceId === "claude-code" || card.sourceId === "codex"))
    .map(card => card.title).join(" · ")
  const importableCount = scanningCards.filter((card) => card.canImport).length
  const includeZcode = scanningCards.some(card => card.sourceId === "zcode" && card.canImport)
  const t3Preview = sources?.find(source => source.sourceId === "t3-code")?.t3Preview
  const historyRows = listCodevalancheDesktopImportHistoryRows({
    history: status?.history ?? [],
    sources: sources ?? [],
    now,
  })

  async function handleAutosyncChange(enabled: boolean) {
    if (disabled || autosyncBusy || !status || partialHistory) return
    const previous = status
    // Optimistic: flip immediately, roll back if the server refuses.
    statusRead.current++
    setStatus({ ...status, autosyncEnabled: enabled })
    setAutosyncBusy(true)
    setActionError(null)
    try {
      const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT, {
        method: archiveImport.ImportAutosync.method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled } satisfies ArchiveImportInput["ImportAutosync"]),
        cache: "no-store",
      })
      const normalized = normalizeCodevalancheDesktopImportAutosyncResponse(await readImportResponse(response, "ImportAutosync"), enabled)
      if (!normalized.ok) {
        setStatus(previous)
        setActionError("settings.import.codevalancheCouldNotUpdateBackgroundSync")
        return
      }
      setStatus((current) =>
        current
          ? { ...current, autosyncEnabled: normalized.enabled, autosyncUpdatedAt: normalized.updatedAt }
          : current)
      await loadStatus()
    } catch {
      setStatus(previous)
      setActionError("settings.import.codevalancheCouldNotUpdateBackgroundSync")
    } finally {
      setAutosyncBusy(false)
    }
  }

  function reportRunFailure(sourceId: string | null) {
    const key = "settings.import.theImportDidNotRun"
    if (sourceId) setRunOutcomes((current) => ({ ...current, [sourceId]: key }))
    else setActionError(key)
  }

  async function checkManualHistory(sourceId: string) {
    if (disabled || partialSources || runningSourceId !== null) return
    setRunningSourceId(sourceId)
    setActionError(null)
    setRunOutcomes(({ [sourceId]: _previous, ...rest }) => rest)
    try {
      const endpoint = sourceId === "t3-code" ? CODEVALANCHE_DESKTOP_IMPORT_T3_PREVIEW_ENDPOINT : CODEVALANCHE_DESKTOP_IMPORT_ZCODE_PREVIEW_ENDPOINT
      const response = await requestCodevalancheRoute(endpoint, { cache: "no-store" })
      const normalized = normalizeCodevalancheDesktopImportSourcesPayload(await readImportResponse(response, "ImportSources"))
      const preview = normalized.ok && normalized.sources.find(source => source.sourceId === sourceId)
      if (!preview) {
        setActionError("settings.import.codevalancheCouldNotReadWhichAppsCanBe")
        return
      }
      setSources(current => current?.map(source => source.sourceId === sourceId
        ? { ...preview, installed: source.installed } : source) ?? null)
    } catch {
      setActionError("settings.import.codevalancheCouldNotReadWhichAppsCanBe")
    } finally {
      setRunningSourceId(null)
    }
  }

  async function handleRunImport(sourceId: string | null) {
    if (disabled || partialSources || runningSourceId !== null) return
    setRunningSourceId(sourceId ?? ALL_SOURCES_RUNNING)
    setActionError(null)
    try {
      const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT, {
        method: archiveImport.ImportRunPost.method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(sourceId ? { sourceId } : includeZcode ? { includeZcode } : {}),
          ...(!sourceId || sourceId === "t3-code" ? { t3Preview } : {}),
        } satisfies ArchiveImportInput["ImportRunPost"]),
        cache: "no-store",
      })
      const normalized = normalizeCodevalancheDesktopImportRunResponse(await readImportResponse(response, "ImportRunPost"), sourceId)
      if (t3Preview && (!sourceId || sourceId === "t3-code")) {
        setSources(current => current?.map(source => source.sourceId === "t3-code"
          ? { ...source, t3Preview: undefined, available: false, conversationCount: 0, unavailableReason: "shared-profile" }
          : source) ?? null)
      }
      if (!normalized.ok) {
        reportRunFailure(sourceId)
        return
      }
      const next: Record<string, ImportResult> = {}
      for (const run of normalized.runs) next[run.sourceId] = keepResult(run)
      setRunOutcomes((current) => ({ ...current, ...next }))
      if (!sourceId && normalized.runs.length === 0) {
        setActionError("settings.import.noDetectedAppsHadAnythingToImport")
      }
      await loadStatus()
    } catch {
      reportRunFailure(sourceId)
    } finally {
      setRunningSourceId(null)
    }
  }

  async function handleChatgptImport() {
    if (disabled || chatgptBusy) return
    const request = buildCodevalancheDesktopChatgptExportRequest(chatgptPath)
    if (!request.ok) {
      setChatgptOutcome(request.key)
      return
    }
    setChatgptBusy(true)
    setChatgptOutcome(null)
    try {
      const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_ENDPOINT, {
        method: archiveImport.ImportFile.method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request.body),
        cache: "no-store",
      })
      const normalized = normalizeCodevalancheDesktopImportChatgptExportResponse(await readImportResponse(response, "ImportFile"))
      if (!normalized.ok) {
        setChatgptOutcome("settings.import.theChatgptExportCouldNotBeImported")
        return
      }
      setChatgptOutcome(keepResult(normalized.run))
      await loadStatus()
      router.refresh()
    } catch {
      setChatgptOutcome("settings.import.theChatgptExportCouldNotBeImported")
    } finally {
      setChatgptBusy(false)
    }
  }

  return (
    <div className={SETTINGS_PAGE_CLASS}>
      {/* A title only (owner, 12 Oct 2026); what each app imported lives on its row and in the history. */}
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.import.searchTitle")}</h2>

      {isLoading ? (
        // Was three bare `animate-pulse` boxes with no role and no label: a
        // ghost only a sighted user could perceive. Same three shapes, one
        // polite announcement, and the bones now come from the platform
        // primitive rather than from a locally invented grey.
        <LoadingState label={settingsT("common.loading")}><SkeletonRegion label={settingsT("common.loading")} className="space-y-3">
          <Skeleton className="h-14 w-full rounded-[var(--cv-radius-panel)]" />
          <Skeleton className="h-24 w-full rounded-[var(--cv-radius-panel)]" />
          <Skeleton className="h-24 w-full rounded-[var(--cv-radius-panel)]" />
        </SkeletonRegion></LoadingState>
      ) : (
        <ImportConversationSearch
          enabled={props.canManage && sourceRows.some(card => card.canImport && ["claude-code", "codex", "cursor"].includes(card.sourceId))}
          busy={runningSourceId !== null || autosyncBusy || chatgptBusy} onImported={loadStatus}>
          {loadError ? (
            <div
              role="alert"
              className="rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-danger)_30%,transparent)] bg-[var(--cv-danger-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-danger)]"
            >
              {settingsT(loadError)}
            </div>
          ) : null}
          {actionError ? (
            <div
              role="alert"
              className="rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-danger)_30%,transparent)] bg-[var(--cv-danger-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-danger)]"
            >
              {settingsT(actionError)}
            </div>
          ) : null}

          <div className={SETTINGS_CARD_CLASS}>
            <div className="flex min-w-0 items-center justify-between gap-6 px-4 py-3">
              <div className="min-w-0">
                <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.common.keepImportsInSync")}</div>
                <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.import.keepInSyncDescription")}</p>
              </div>
              <Switch
                checked={status?.autosyncEnabled === true}
                disabled={disabled || autosyncBusy || status === null || partialHistory}
                aria-label={settingsT("settings.common.keepImportsInSync")}
                onCheckedChange={(enabled) => void handleAutosyncChange(enabled)}
              />
            </div>
            {status?.autosyncEnabled && status.syncHealth?.healthy === false ? (
              <div className="flex items-center justify-between gap-4 border-t border-[var(--cv-border-subtle)] px-4 py-3" role="status" data-testid="codevalanche-import-sync-health">
                <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.import.syncInterrupted")}</p>
                <Button type="button" variant="outline" size="sm" disabled={disabled || autosyncBusy || partialHistory} data-testid="codevalanche-import-sync-retry" onClick={() => handleAutosyncChange(true)}>
                  {settingsT("settings.import.retrySync")}
                </Button>
              </div>
            ) : null}
          </div>

          <section className={SETTINGS_GROUP_CLASS}>
            <div className="flex items-center justify-between gap-4">
              <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.import.detectedApps")}</h3>
              {!partialSources && importableCount > 0 && <Button
                type="button"
                disabled={disabled || runningSourceId !== null}
                onClick={() => void handleRunImport(null)}
              >
                {runningSourceId === ALL_SOURCES_RUNNING ? settingsT("settings.common.importing") : settingsT("settings.import.importAll")}
              </Button>}
            </div>

            {(partialSources || (scanningCards.length === 0 && loadError)) && (
              <ErrorState message={settingsT("settings.import.detectedAppsCouldNotBeListed")} retryLabel={settingsT("common.retry")} onRetry={() => setRetryKey(key => key + 1)} />
            )}
            {scanningCards.length === 0 ? (
              !loadError && !partialSources && <EmptyState message={settingsT("settings.import.noImportableAppsWereFoundOnThisPc")} actionLabel={settingsT("common.refresh")} onAction={() => setRetryKey(key => key + 1)} />
            ) : sourceRows.length > 0 && (
              <ul aria-label={settingsT("settings.import.detectedApps")} className={SETTINGS_CARD_CLASS + " divide-y divide-[var(--cv-border-subtle)]"}>
                {sourceRows.map(card => (
                  <li key={card.sourceId}>
                    <CodevalancheDesktopImportSourceCard card={card}
                      busy={runningSourceId === card.sourceId || (card.canImport && runningSourceId === ALL_SOURCES_RUNNING)}
                      outcome={displayResult(runOutcomes[card.sourceId])}
                      disabled={disabled || partialSources || runningSourceId !== null}
                      onImport={() => card.canCheck ? void checkManualHistory(card.sourceId) : void handleRunImport(card.sourceId)} />
                  </li>
                ))}
              </ul>
            )}

            {detectedOnly.length > 0 && (
              <div className={SETTINGS_CARD_CLASS}>
                <ul className="divide-y divide-[var(--cv-border-subtle)]">
                  {detectedOnly.map(card => (
                    <li key={card.sourceId} className="flex items-center gap-2 px-4 py-3">
                      <ImportSourceLogo sourceId={card.sourceId} />
                      <span className={SETTINGS_ROW_LABEL_CLASS}>{card.title}</span>
                      <span className="ms-auto text-end text-platform-caption text-[var(--cv-fg-muted)]">{card.detectionLabel}</span>
                    </li>
                  ))}
                </ul>
                <div className={`${SETTINGS_ROW_DESCRIPTION_CLASS} px-4 pb-3`}>
                  <p>{settingsT("settings.import.noDirectImport")}</p>
                  {originals && <p>{settingsT("settings.import.availableOriginals", { sources: originals })}</p>}
                </div>
              </div>
            )}

            <div className="rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-4">
              <div className="mb-1 flex items-center gap-2">
                <ImportSourceLogo sourceId={CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID} />
                <span className={SETTINGS_ROW_LABEL_CLASS}>{chatgptSource?.label || settingsT("settings.import.chatgptExport")}</span>
              </div>
              <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.import.exportYourDataFromChatgptSettingsThenPoint")}</p>
              <div className="mt-3 flex items-center gap-2">
                <Input
                  value={chatgptPath}
                  placeholder={settingsT("settings.import.chatgptExportFilePathPlaceholder")}
                  disabled={disabled || chatgptBusy}
                  aria-label={settingsT("settings.import.chatgptExportFilePath")}
                  onChange={(event) => {
                    setChatgptPath(event.target.value)
                    setChatgptOutcome(null)
                  }}
                  className="h-[var(--cv-control-md)]"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="shrink-0"
                  disabled={disabled || chatgptBusy}
                  onClick={() => void handleChatgptImport()}
                >
                  {chatgptBusy ? settingsT("settings.common.importing") : settingsT("common.import")}
                </Button>
              </div>
              {status?.lastSyncBySource[CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID] && (
                <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">
                  {formatCodevalancheDesktopImportLastSync(status.lastSyncBySource[CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID], now)}
                </p>
              )}
              {chatgptOutcome ? (
                <div
                  className={`mt-1 text-platform-caption ${
                    chatgptOutcome.isError ? "text-[var(--cv-danger)]" : "text-[var(--cv-fg-muted)]"
                  }`}
                  role={chatgptOutcome.isError ? "alert" : undefined}
                >
                  {chatgptOutcome.message}
                </div>
              ) : null}
            </div>
          </section>

          <section className={SETTINGS_GROUP_CLASS}>
            <div className={SETTINGS_CARD_CLASS}>
              <Button variant="native" size="unstyled"
                type="button"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen((open) => !open)}
                className="ui-hover-surface flex min-h-[var(--cv-control-lg)] w-full items-center gap-2 rounded-[var(--cv-radius-control)] px-4 py-2 text-start"
              >
                {historyOpen ? (
                  <ChevronDown className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                ) : (
                  <ChevronRight className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                )}
                <span className="text-platform-caption font-semibold text-[var(--cv-fg)]">
                  {settingsT("settings.import.importHistory")}</span>
                <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                  {historyRows.length > 0 ? `(${historyRows.length})` : ""}
                </span>
              </Button>
              {partialHistory && (
                <ErrorState message={settingsT("settings.import.codevalancheCouldNotReadTheImportStatus")} retryLabel={settingsT("common.retry")} onRetry={() => setRetryKey(key => key + 1)} />
              )}
              {historyOpen ? (
                status === null ? (
                  <ErrorState message={settingsT("settings.import.codevalancheCouldNotReadTheImportStatus")} retryLabel={settingsT("common.retry")} onRetry={() => setRetryKey(key => key + 1)} />
                ) : historyRows.length === 0 ? (
                  <EmptyState message={settingsT("settings.import.noImportsYet")} actionLabel={settingsT("common.refresh")} onAction={() => setRetryKey(key => key + 1)} />
                ) : (
                  <div className="border-t border-[var(--cv-border-subtle)]">
                    {historyRows.map((row) => (
                      <div
                        key={row.id}
                        className="flex min-w-0 items-start justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0"
                      >
                        <div className="min-w-0">
                          <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
                            {row.sourceLabel}
                            <span className="ml-2 font-normal text-[var(--cv-fg-muted)]">{row.modeLabel}</span>
                          </div>
                          <div className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                            {row.countsLabel}
                          </div>
                          {row.error ? (
                            <div className="mt-1 text-platform-caption text-[var(--cv-danger)]">
                              {row.error}
                            </div>
                          ) : null}
                        </div>
                        <span
                          title={row.whenIso || undefined}
                          className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]"
                        >
                          {row.whenLabel}
                        </span>
                      </div>
                    ))}
                  </div>
                )
              ) : null}
            </div>
          </section>
        </ImportConversationSearch>
      )}
    </div>
  )
}

export function CodevalancheDesktopImportSourceCard(input: {
  readonly card: CodevalancheDesktopImportSourceCardView
  readonly busy: boolean
  readonly outcome?: CodevalancheDesktopImportRunOutcome
  readonly disabled: boolean
  readonly onImport: () => void
}) {
  const { card, busy, outcome } = input
  return (
    <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 px-4 py-3">
      <ImportSourceLogo sourceId={card.sourceId} />
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-36 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className={SETTINGS_ROW_LABEL_CLASS}>{card.title}</span>
            {card.detectionLabel && <span className="text-platform-caption text-[var(--ui-text-muted)]">{card.detectionLabel}</span>}
          </div>
          {!card.canCheck && <p className="text-platform-caption text-[var(--ui-text-muted)]" title={card.storagePath ?? undefined}>
            {card.stateLabel}
          </p>}
          {card.lastSyncLabel && <p className="text-platform-caption text-[var(--ui-text-muted)]">{card.lastSyncLabel}</p>}
          {outcome ? (
            <div
              className={`mt-1 text-platform-caption ${
                outcome.isError ? "text-[var(--cv-danger)]" : "text-[var(--cv-fg-muted)]"
              }`}
              role={outcome.isError ? "alert" : undefined}
            >
              {outcome.message}
            </div>
          ) : null}
        </div>
        {(card.canImport || card.canCheck) && <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={input.disabled}
          onClick={input.onImport}
        >
          {card.canCheck
            ? settingsT(busy ? "settings.import.checkingHistory" : "settings.import.checkHistory")
            : busy ? settingsT("settings.common.importing") : settingsT("common.import")}
        </Button>}
      </div>
      {(card.canCheck || card.manualLimit) && (
        <p className="col-start-2 text-platform-caption text-[var(--ui-text-muted)]">
          {card.canCheck && <span>{card.stateLabel}</span>} {card.manualLimit}
        </p>
      )}
    </div>
  )
}
