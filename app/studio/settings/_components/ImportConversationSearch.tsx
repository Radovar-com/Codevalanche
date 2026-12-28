"use client"

import { useEffect, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Search } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { EmptyState } from "@/components/ui/screen-states"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { normalizeConversationSearchNeedle } from "@/lib/codevalanche/workspace/workspaceConversationSearchText"
import { isRecord } from "@/lib/isRecord"
import { formatCodevalancheSettingsDate, translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import {
  CODEVALANCHE_DESKTOP_IMPORT_CONVERSATIONS_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT,
  codevalancheDesktopImportSourceFallbackLabel,
  normalizeCodevalancheDesktopImportRunResponse,
} from "./codevalancheDesktopImportSectionModel.ts"

const pageSize = 30

function searchText(value: string) {
  return normalizeConversationSearchNeedle(value).replaceAll("\\", "/")
}

function importCandidate(value: unknown) {
  if (!isRecord(value)) return []
  const { sourceId, preview, title, externalId, sourcePath, updatedAt } = value
  if (typeof sourceId !== "string" || !["codex", "claude-code", "cursor"].includes(sourceId)
    || typeof preview !== "string" || !/^[a-f0-9]{64}$/.test(preview)
    || typeof title !== "string" || typeof externalId !== "string") return []
  const path = typeof sourcePath === "string" ? sourcePath : ""
  const date = typeof updatedAt === "string" && Number.isFinite(Date.parse(updatedAt)) ? updatedAt : null
  return [{ sourceId, preview, title: title || externalId, externalId, path, date,
    fields: [title, externalId, path].map(searchText) }]
}

type ImportCandidateRow = ReturnType<typeof importCandidate>[number]
type ImportCatalog = { rows: ImportCandidateRow[]; incomplete: boolean }
type ImportSearchProps = { enabled: boolean; busy: boolean; onImported: () => Promise<unknown>; children: ReactNode }

export function ImportConversationSearch(props: ImportSearchProps) {
  return props.enabled ? <ConversationLookup {...props} /> : props.children
}

function ConversationLookup(props: ImportSearchProps) {
  const [query, setQuery] = useState("")
  const [catalog, setCatalog] = useState<ImportCatalog | null>(null)
  const [revision, setRevision] = useState(0)
  const [limit, setLimit] = useState(pageSize)
  const [pending, setPending] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [done, setDone] = useState<Record<string, "settings.import.imported" | "settings.import.nothingNewToImport">>({})
  const needle = searchText(query)
  const searching = Boolean(needle)

  // The text stays on this device. Read once per search session, never per character.
  useEffect(() => {
    if (!searching) return
    const controller = new AbortController()
    const signal = controller.signal
    void (async () => {
      try {
        const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_CONVERSATIONS_ENDPOINT, { cache: "no-store", signal })
        const payload: unknown = await response.json()
        if (signal.aborted) return
        if (response.ok && isRecord(payload) && payload.ok === true && Array.isArray(payload.conversations)) {
          const rows = payload.conversations.flatMap(importCandidate)
          setCatalog({ rows, incomplete: payload.incomplete === true || rows.length !== payload.conversations.length })
          return
        }
      } catch {
        if (signal.aborted) return
      }
      setCatalog({ rows: [], incomplete: true })
    })()
    return () => controller.abort()
  }, [searching, revision])

  function reload() {
    setCatalog(null)
    setRevision(current => current + 1)
  }

  async function importOne({ sourceId, preview }: ImportCandidateRow) {
    if (pending || props.busy || done[preview]) return
    setPending(preview)
    setFailed(null)
    try {
      const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT + "?single=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceId: "single", selection: { sourceId, preview } }),
      })
      if (response.status === 409) reload()
      const result = normalizeCodevalancheDesktopImportRunResponse(await response.json())
      const run = result.ok && result.runs.length === 1 ? result.runs[0] : null
      if (!response.ok || !run || run.sourceId !== sourceId || run.error || run.conversationsSkipped) {
        setFailed(preview)
        return
      }
      const changed = run.conversationsImported || run.conversationsUpdated || run.messagesImported
      setDone(current => ({ ...current, [preview]: changed ? "settings.import.imported" : "settings.import.nothingNewToImport" }))
      void props.onImported()
    } catch {
      setFailed(preview)
    } finally {
      setPending(null)
    }
  }

  const matches = catalog?.rows.filter(row => row.fields.some(field => field.includes(needle))) ?? []
  const label = settingsT("settings.import.searchConversations")
  return <>
    <div className="relative">
      <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[var(--ui-text-muted)]" />
      <Input type="search" dir="auto" autoComplete="off" className="px-10" placeholder={label} aria-label={label}
        disabled={props.busy || !!pending} value={query} onChange={event => {
          const value = event.currentTarget.value
          setQuery(value)
          setLimit(pageSize)
          setFailed(null)
          if (!searchText(value)) {
            setCatalog(null)
            setDone({})
          }
        }} />
    </div>
    {!searching ? props.children : <>
      {failed && <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{settingsT("settings.import.theImportDidNotRun")}</p>}
      {!catalog ? <p role="status" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("common.loading")}</p>
        : catalog.incomplete ? <div role="alert" className={SETTINGS_ROW_DESCRIPTION_CLASS}>
          {settingsT("settings.import.sourceUnavailable")} <Button type="button" size="sm" variant="outline" disabled={!!pending} onClick={reload}>{settingsT("common.retry")}</Button>
        </div> : !matches.length && <EmptyState variant="inline" role="status" className={SETTINGS_ROW_DESCRIPTION_CLASS} message={settingsT("settings.import.noConversationsFound")} />}
      {matches.length > 0 && <ul aria-label={label} className={SETTINGS_CARD_CLASS + " divide-y divide-[var(--cv-border-subtle)]"}>
        {matches.slice(0, limit).map(row => <li key={row.preview} className="flex min-w-0 items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0" title={row.path || row.externalId}>
            <p dir="auto" className={SETTINGS_ROW_LABEL_CLASS + " [overflow-wrap:anywhere]"}>{row.title}</p>
            <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
              <bdi>{codevalancheDesktopImportSourceFallbackLabel(row.sourceId)}</bdi>
              {row.date && <> · {formatCodevalancheSettingsDate(row.date, { month: "long", year: false })}</>}
            </p>
          </div>
          {done[row.preview] ? <span role="status" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT(done[row.preview]!)}</span>
            : <Button type="button" size="sm" disabled={!!pending || props.busy} onClick={() => void importOne(row)}>
              {settingsT(pending === row.preview ? "settings.common.importing" : "common.import")}
            </Button>}
        </li>)}
      </ul>}
      {matches.length > limit && <Button type="button" size="sm" variant="outline" onClick={() => setLimit(size => size + pageSize)}>{settingsT("settings.import.showMore")}</Button>}
    </>}
  </>
}
