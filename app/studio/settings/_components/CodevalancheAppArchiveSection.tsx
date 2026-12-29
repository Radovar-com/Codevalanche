"use client"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { ArchiveRestore, ChevronLeft, ChevronRight, Ellipsis, FolderOpen, Paperclip, Settings, Trash2, X, ListChecks } from "@/components/ui/icons"
import { SearchField } from "@/components/ui/search-field"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter } from "@/components/ui/alert-dialog"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"
import { SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { cn } from "@/lib/utils"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { formatCodevalancheDateTime } from "@/lib/localization/codevalancheTimeFormat"
import type { CodevalancheDesktopArchiveSettings } from "@/lib/desktop/settings/codevalancheDesktopArchiveSettings"
import {
  loadCodevalancheAppArchive,
  readCodevalancheArchiveExcerpt,
  deleteCodevalancheAppArchiveEntries,
  projectCodevalancheAppArchiveProjectlessWorkspaceIds,
  projectCodevalancheAppArchiveSources,
  unarchiveCodevalancheAppArchiveEntries,
  type CodevalancheAppArchiveEntry,
} from "./codevalancheAppArchiveModel"
import {
  CODEVALANCHE_APP_ARCHIVE_SORT_KEYS,
  buildCodevalancheAppArchiveRows,
  buildCodevalancheAppArchiveUnarchivePlan,
  buildCodevalancheAppArchiveView,
  pruneCodevalancheAppArchiveSelection,
  toggleCodevalancheAppArchiveSelection,
  type CodevalancheAppArchiveRow,
  type CodevalancheAppArchiveSortKey,
} from "./codevalancheAppArchiveGroupingModel"
import { CodevalancheDesktopSettingsArchiveAutomationSection } from "./CodevalancheDesktopSettingsArchiveAutomationSection"
import { CodevalancheDiskCleanupSection } from "./disk-cleanup/CodevalancheDiskCleanupSection"
import { CodevalancheStorageSection } from "./storage/CodevalancheStorageSection"
import { CodevalancheDiskSpaceSection } from "./storage/CodevalancheDiskSpaceSection"
import { CodevalancheAppRemovedProjectsSection } from "./CodevalancheAppRemovedProjectsSection"

/** Project-scoped archive actions. Project folders are never deletion targets. */
export function CodevalancheAppArchiveSection(input: {
  readonly workspaces: readonly CodevalancheWorkspaceSummary[]
  readonly archiveSettings: CodevalancheDesktopArchiveSettings
  readonly isSaving?: boolean
  readonly canSave?: boolean
  readonly disabledReason?: string | null
  readonly onArchiveSettingsChange: (next: CodevalancheDesktopArchiveSettings) => boolean | Promise<boolean>
}) {
  const [entries, setEntries] = useState<CodevalancheAppArchiveEntry[]>([])
  const groupPrefix = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const preferences = useRef<HTMLHeadingElement>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [query, setQuery] = useState("")
  const [projectFilter, setProjectFilter] = useState("all")
  const [sortKey, setSortKey] = useState<CodevalancheAppArchiveSortKey>("newest")
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<readonly string[]>([])
  const [selectedKeys, setSelectedKeys] = useState<readonly string[]>([])
  const [readPhase, setReadPhase] = useState<"loading" | "ready" | "failed">("loading")
  const [failedCount, setFailedCount] = useState(0)
  const [mutationError, setMutationError] = useState<
    { key: "archive.list.unarchiveFailed" } | { key: "archive.list.delete.failed"; count: number } | null
  >(null)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [refusedCount, setRefusedCount] = useState(0)
  const [reloadToken, setReloadToken] = useState(0)
  const [deleteTarget, setDeleteTarget] = useState<{ projectId: string; project: string | null; keys: readonly string[]; wholeProject: boolean } | null>(null)
  const mutationPending = useRef(false)
  const { translator, presentation } = useCodevalancheLocalization()
  const loading = readPhase === "loading"
  const error = mutationError
    ? translator.t(mutationError.key, "count" in mutationError ? { count: mutationError.count } : undefined)
    : readPhase === "failed" ? translator.t("archive.list.loadFailed") : null

  const reload = useCallback(() => setReloadToken((token) => token + 1), [])

  useEffect(() => {
    let active = true
    setReadPhase("loading")
    void loadCodevalancheAppArchive(input.workspaces)
      .then((result) => {
        if (!active) return
        setEntries(result.entries)
        setFailedCount(result.failedWorkspaceIds.length)
        setMutationError(null)
        setReadPhase("ready")
      })
      .catch(() => {
        if (!active) return
        setMutationError(null)
        setReadPhase("failed")
      })
    return () => { active = false }
  }, [input.workspaces, reloadToken])

  const rows = useMemo(() => buildCodevalancheAppArchiveRows({
    presentation,
    sources: projectCodevalancheAppArchiveSources(entries),
    projects: input.workspaces.map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      rootDir: workspace.rootDir,
    })),
    projectlessWorkspaceIds: projectCodevalancheAppArchiveProjectlessWorkspaceIds(entries),
  }), [entries, input.workspaces, presentation])

  const view = useMemo(
    () => buildCodevalancheAppArchiveView({ rows, projectFilter, query, sortKey }),
    [rows, projectFilter, query, sortKey],
  )

  useEffect(() => {
    setSelectedKeys((current) => {
      const pruned = pruneCodevalancheAppArchiveSelection(current, view)
      return pruned.length === current.length ? current : pruned
    })
  }, [view])

  async function showExcerpt(row: CodevalancheAppArchiveRow) {
    const source = entries.find(entry => entry.workspace.id === row.workspaceId && entry.conversation.id === row.conversationId)
    if (!source) return false
    const excerpt = await readCodevalancheArchiveExcerpt(row)
    // Never attach a late response to a refreshed catalog or to a different namesake.
    if (!excerpt) return false
    setEntries(current => current.map(entry => entry === source ? { ...entry, excerpt } : entry))
    return true
  }

  function dismissArchiveError() {
    setMutationError(null)
    setReadPhase(phase => phase === "failed" ? "ready" : phase)
  }

  async function unarchiveKeys(keys: readonly string[]) {
    if (mutationPending.current || keys.length === 0) return
    const plan = buildCodevalancheAppArchiveUnarchivePlan({ rows, selectedKeys: keys })
    setRefusedCount(plan.refused.length)
    if (plan.restore.length === 0) return
    mutationPending.current = true
    setPendingKey(keys.length === 1 ? keys[0]! : "selection")
    dismissArchiveError()
    try {
      const result = await unarchiveCodevalancheAppArchiveEntries(plan.restore.map((row) => ({
        workspaceId: row.workspaceId,
        conversationId: row.conversationId,
      })))
      const restored = new Set(result.restored.map((ref) => `${ref.workspaceId}:${ref.conversationId}`))
      setEntries((current) => current.filter((entry) =>
        !restored.has(`${entry.workspace.id}:${entry.conversation.id}`)))
      setSelectedKeys((current) => current.filter((key) => !restored.has(key)))
      // The project was removed after this list was read: trying again cannot help, and the page has a sentence for it.
      const removed = result.failed.filter(({ error }) => error === "archive_project_removed").length
      if (removed > 0) setRefusedCount(plan.refused.length + removed)
      if (result.failed.length > removed) setMutationError({ key: "archive.list.unarchiveFailed" })
      window.dispatchEvent(new Event("codevalanche-conversations-changed"))
    } finally {
      mutationPending.current = false
      setPendingKey(null)
    }
  }

  function confirmDeletion(projectId: string, wholeProject: boolean) {
    if (mutationPending.current || loading) return
    const candidates = rows.filter((row) => row.groupId === projectId && (wholeProject || selectedKeys.includes(row.key)))
    if (!candidates.length) return
    setDeleteTarget({ projectId, project: candidates[0]!.projectless ? null : candidates[0]!.projectName, keys: candidates.map((row) => row.key), wholeProject })
  }

  async function deleteConfirmed() {
    const target = deleteTarget
    if (!target || mutationPending.current) return
    const candidates = rows.filter((row) => row.groupId === target.projectId && target.keys.includes(row.key))
    // The confirmed rows left the list meanwhile (a refresh): nothing to send.
    if (!candidates.length) { setDeleteTarget(null); return }
    mutationPending.current = true
    setPendingKey("delete")
    dismissArchiveError()
    try {
      const result = await deleteCodevalancheAppArchiveEntries(target.projectId, candidates.map((row) => ({ workspaceId: row.workspaceId, conversationId: row.conversationId })))
      const deleted = new Set(result.deleted.map((ref) => `${ref.workspaceId}:${ref.conversationId}`))
      setEntries((current) => current.filter((entry) => !deleted.has(`${entry.workspace.id}:${entry.conversation.id}`)))
      setSelectedKeys((current) => current.filter((key) => !deleted.has(key)))
      // Every archived row is deletable; what stays was refused for a reason
      // that can pass (a run still going, a row that changed), so "try again".
      if (result.failed.length) setMutationError({ key: "archive.list.delete.failed", count: result.failed.length })
      if (deleted.size) window.dispatchEvent(new Event("codevalanche-conversations-changed"))
    } finally {
      setDeleteTarget(null)
      setPendingKey(null)
      mutationPending.current = false
    }
  }

  const selectionProjectId = rows.find((row) => selectedKeys.includes(row.key))?.groupId
  const settingsLabel = [translator.t("settings.archive.autoArchive.label"), translator.t("settings.storage.title")].join(" · ")
  function openView(settings: boolean) {
    setShowSettings(settings)
    requestAnimationFrame(() => {
      const target = settings ? preferences.current : heading.current
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: "start" })
    })
  }

  return (
    <div className={cn(SETTINGS_PAGE_CLASS, "@container min-w-0 space-y-3")} data-testid="codevalanche-app-archive">
      {/* Keep both views mounted so returning preserves selection, drafts and Undo. */}
      <div hidden={showSettings} className="space-y-3">
        {/* #132: the page is titled exactly as its Settings menu item. */}
        <div className="flex items-center justify-between gap-2">
          <h2 ref={heading} tabIndex={-1} className={cn(SETTINGS_PAGE_TITLE_CLASS, "min-w-0 scroll-mt-4 [overflow-wrap:anywhere]", PLATFORM_FOCUS_RING_CLASS)}>
            {translator.t("settings.navigation.appArchive")}
          </h2>
          <Button type="button" variant="ghost" size="sm" title={settingsLabel}
            aria-label={[translator.t("settings.dialog.settings"), settingsLabel].join(" · ")} aria-controls={`${groupPrefix}-preferences`}
            onClick={() => openView(true)}>
            <Settings aria-hidden />
            <span className="hidden @xs:inline">{translator.t("settings.dialog.settings")}</span>
          </Button>
        </div>

        <div className="grid min-w-0 grid-cols-2 items-center gap-2 @[34rem]:grid-cols-[minmax(0,1fr)_9rem_8.5rem]">
          <SearchField
            aria-label={translator.t("archive.list.search.label")}
            placeholder={translator.t("archive.list.search.placeholder")}
            value={query}
            onValueChange={setQuery}
            className="col-span-2 min-w-0 @[34rem]:col-span-1"
          />
          <Select value={projectFilter} onValueChange={setProjectFilter}>
            <SelectTrigger presentation="caption" size="default" aria-label={translator.t("archive.list.filter.label")} className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{translator.t("archive.list.filter.all")}</SelectItem>
              {view.filterOptions.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.kind === "projectless"
                    ? translator.t("archive.list.group.projectless")
                    : option.projectName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={sortKey} onValueChange={(value) => setSortKey(value as CodevalancheAppArchiveSortKey)}>
            <SelectTrigger presentation="caption" size="default" aria-label={translator.t("archive.list.sort.label")} className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CODEVALANCHE_APP_ARCHIVE_SORT_KEYS.map((key) => (
                <SelectItem key={key} value={key}>{translator.t(`archive.list.sort.${key}`)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {selectedKeys.length > 0 ? (
          <div className="cv-surface-enter flex flex-wrap items-center gap-1">
            <Button type="button" size="icon-sm" variant="ghost" disabled={pendingKey !== null}
              aria-label={translator.t("archive.list.clearSelection")} title={translator.t("archive.list.clearSelection")}
              onClick={() => { setSelectedKeys([]); heading.current?.focus() }}>
              <X aria-hidden />
            </Button>
            <span role="status" className="text-platform-caption font-medium text-[var(--cv-fg-secondary)]">
              {translator.t("archive.list.selected", { count: selectedKeys.length })}
            </span>
            <div className="ms-auto flex min-w-0 items-center gap-1">
              <Button type="button" size="sm" disabled={pendingKey !== null || loading}
                aria-label={translator.t("archive.list.unarchiveSelected")} onClick={() => void unarchiveKeys(selectedKeys)}>
                <ArchiveRestore aria-hidden />
                {translator.t("archive.list.unarchive")}
              </Button>
              <Button type="button" size="icon-sm" variant="ghost" disabled={pendingKey !== null || loading}
                aria-label={translator.t("archive.list.deleteSelected")} title={translator.t("archive.list.deleteSelected")}
                onClick={() => selectionProjectId && confirmDeletion(selectionProjectId, false)}>
                <Trash2 aria-hidden />
              </Button>
            </div>
          </div>
        ) : null}

        {refusedCount > 0 ? (
          <p role="status" className="text-sm text-[var(--cv-fg-secondary)]">
            {translator.t("archive.list.refused", { count: refusedCount })}
          </p>
        ) : null}
        {failedCount > 0 ? (
          <p role="status" className="text-sm text-[var(--cv-fg-secondary)]">
            {translator.t("archive.list.partialLoad", { count: failedCount })}
          </p>
        ) : null}
        {error ? <ErrorState message={error} retryLabel={translator.t("common.refresh")} onRetry={reload} /> : null}
        {loading && rows.length === 0 ? <LoadingState label={translator.t("archive.list.loading")} /> : null}
        {!loading && !error && view.groups.length === 0 ? (
          <EmptyState message={rows.length === 0 ? translator.t("archive.list.empty") : translator.t("archive.list.emptySearch")} actionLabel={translator.t("common.refresh")} onAction={() => { setQuery(""); setProjectFilter("all"); reload() }} />
        ) : null}

        <div className="space-y-4">
          {view.groups.map((group) => {
            const groupLabel = group.kind === "projectless"
              ? translator.t("archive.list.group.projectless")
              : group.projectName
            const collapsed = collapsedGroupIds.includes(group.id)
            const panelId = `codevalanche-app-archive-${groupPrefix}-${group.id}`
            return (
              <section aria-label={groupLabel} className="min-w-0 space-y-1" key={group.id} data-testid={`codevalanche-app-archive-group-${group.id}`}>
                <div className="flex items-center gap-2">
                  <Button variant="native" size="unstyled"
                    type="button"
                    aria-expanded={!collapsed}
                    aria-controls={panelId}
                    aria-label={translator.t("archive.list.group.collapse", { group: groupLabel })}
                    onClick={() => setCollapsedGroupIds((current) => current.includes(group.id)
                      ? current.filter((id) => id !== group.id)
                      : [...current, group.id])}
                    className={cn("ui-hover-surface flex min-w-0 flex-1 items-center gap-2 rounded-[var(--cv-radius-control)] px-1 py-2 text-start", PLATFORM_FOCUS_RING_CLASS)}
                  >
                    <ChevronRight className={cn("cv-disclosure-chevron size-[var(--cv-icon)]", collapsed ? "rtl:rotate-180" : "rotate-90")} aria-hidden />
                    <FolderOpen aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                    <span title={groupLabel} className="truncate text-sm font-semibold text-[var(--cv-fg)]">{groupLabel}</span>
                    <span className="shrink-0 text-xs text-[var(--cv-fg-muted)]">
                      {translator.t("archive.list.group.count", { count: group.count })}
                    </span>
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button type="button" variant="ghost" size="icon-sm" disabled={pendingKey !== null || loading}
                        aria-label={translator.t("settings.browser.historyRowMenu", { title: groupLabel })}>
                        <Ellipsis aria-hidden />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem disabled={pendingKey !== null || loading} onSelect={() => setSelectedKeys(group.rows.every((row) => selectedKeys.includes(row.key)) ? [] : group.rows.map((row) => row.key))}>
                        <ListChecks aria-hidden />
                        {translator.t(group.rows.every((row) => selectedKeys.includes(row.key)) ? "archive.list.clearSelection" : "archive.list.selectAll")}
                      </DropdownMenuItem>
                      <DropdownMenuItem variant="destructive" disabled={pendingKey !== null || loading} onSelect={() => confirmDeletion(group.id, true)}>
                        <Trash2 aria-hidden />
                        {translator.t("archive.list.deleteProject")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <div id={panelId} hidden={collapsed} className={collapsed ? undefined : cn(CARD_SURFACE_CLASS, "cv-surface-enter overflow-hidden divide-y divide-[var(--cv-border-subtle)]")}>
                  {collapsed ? null : group.rows.map((row) => (
                    <CodevalancheArchiveRow
                      key={row.key}
                      row={row}
                      selected={selectedKeys.includes(row.key)}
                      pending={pendingKey !== null || loading}
                      restoring={pendingKey === row.key || (pendingKey === "selection" && selectedKeys.includes(row.key))}
                      onToggleSelected={() =>
                        setSelectedKeys((current) => toggleCodevalancheAppArchiveSelection(selectionProjectId === row.groupId ? current : [], row.key))}
                      onUnarchive={() => void unarchiveKeys([row.key])}
                      onPreview={() => showExcerpt(row)}
                      formatTime={(iso) => formatCodevalancheDateTime(iso, presentation)}
                      t={translator.t}
                    />
                  ))}
                </div>
              </section>
            )
          })}
        </div>

        {/* Under the list: its search stays at the top however many projects were removed. */}
        <CodevalancheAppRemovedProjectsSection onDeleted={reload} />
      </div>

      <section hidden={!showSettings} id={`${groupPrefix}-preferences`} aria-label={settingsLabel} className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 ref={preferences} tabIndex={-1} className={cn(SETTINGS_PAGE_TITLE_CLASS, "min-w-0 scroll-mt-4 [overflow-wrap:anywhere]", PLATFORM_FOCUS_RING_CLASS)}>
            {settingsLabel}
          </h2>
          <Button type="button" variant="ghost" size="sm"
            aria-label={[translator.t("common.back"), translator.t("settings.navigation.appArchive")].join(" · ")}
            onClick={() => openView(false)}>
            <ChevronLeft className="rtl:rotate-180" aria-hidden />
            {translator.t("common.back")}
          </Button>
        </div>
        <CodevalancheDesktopSettingsArchiveAutomationSection
          settings={input.archiveSettings}
          isSaving={input.isSaving === true}
          canSave={input.canSave !== false}
          disabledReason={input.disabledReason ?? null}
          onChange={input.onArchiveSettingsChange}
          onArchiveChanged={reload}
          extraRows={<><CodevalancheStorageSection /><CodevalancheDiskSpaceSection active={showSettings} /><CodevalancheDiskCleanupSection /></>}
        />
      </section>

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !mutationPending.current) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{translator.t("archive.list.delete.title")}</AlertDialogTitle>
            <AlertDialogDescription>{deleteTarget ? translator.t(deleteTarget.wholeProject ? "archive.list.delete.projectDescription" : "archive.list.delete.selectedDescription", { count: deleteTarget.keys.length, project: deleteTarget.project ?? translator.t("archive.list.group.projectless") }) : null}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button type="button" variant="outline" disabled={pendingKey !== null} onClick={() => setDeleteTarget(null)}>{translator.t("archive.list.delete.cancel")}</Button>
            <Button type="button" disabled={pendingKey !== null} onClick={() => void deleteConfirmed()}>{translator.t("archive.list.delete.confirm")}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export function CodevalancheArchiveRow(input: {
  readonly row: CodevalancheAppArchiveRow
  readonly selected: boolean
  readonly pending: boolean
  /** Only the rows an unarchive is acting on; a delete or a reload is not a restore. */
  readonly restoring: boolean
  readonly onToggleSelected: () => void
  readonly onUnarchive: () => void
  readonly onPreview?: () => Promise<boolean>
  readonly formatTime: (iso: string) => string
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string
}) {
  const { row, t, onPreview } = input
  const [preview, setPreview] = useState<"idle" | "loading" | "failed">("idle")
  const date = t(row.archivedAt ? "archive.list.row.archivedAt" : "archive.list.row.lastChangedAt", {
    time: row.dateLabel || input.formatTime(row.archivedAt ?? row.lastChangedAt),
  })
  const created = row.createdLabel ? t("archive.list.row.createdAt", { time: row.createdLabel }) : ""
  const files = row.fileNames.join(" · ")
  const identity = [row.title, !row.projectless && row.projectName, created, date, row.recap, files].filter(Boolean).join(" · ")
  const action = input.restoring ? t("archive.list.unarchiving") : t("archive.list.unarchive")
  return (
    <article data-selected={input.selected} className="flex items-center gap-3 px-3 py-2 data-[selected=true]:bg-[var(--cv-surface-selected)] [content-visibility:auto] [contain-intrinsic-block-size:auto_4rem]">
      <Checkbox
        aria-label={row.namesake ? identity : row.title}
        checked={input.selected}
        disabled={input.pending}
        onChange={input.onToggleSelected}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-col gap-1 @2xl:flex-row @2xl:flex-wrap @2xl:items-baseline @2xl:justify-between @2xl:gap-x-3">
          <h3 className="min-w-0 text-sm font-medium text-[var(--cv-fg)] [overflow-wrap:anywhere]" title={row.title}>{row.title}</h3>
          <p className="text-platform-caption text-[var(--cv-fg-muted)]">
            {created ? <><span className="block @md:inline">{created}</span><span className="hidden @md:inline"> · </span></> : null}
            {date}
          </p>
        </div>
        {row.recap ? <p dir="auto" className="mt-1 text-platform-caption text-[var(--cv-fg-secondary)] [overflow-wrap:anywhere]">{row.recap}</p> : null}
        {onPreview && row.namesake && !row.recap && !files && row.restorable && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--cv-fg-muted)]">
            {preview !== "idle" && <span role="status">{t(preview === "loading" ? "common.loading" : "settings.archive.excerptUnavailable")}</span>}
            {preview !== "loading" && !input.pending && (
              <Button type="button" size="sm" variant="ghost" onClick={async () => {
                setPreview("loading")
                setPreview(await onPreview() ? "idle" : "failed")
              }}>
                {t("settings.archive.showExcerpt")}
              </Button>
            )}
          </div>
        )}
        {files ? <p className="mt-1 flex items-center gap-1 text-xs text-[var(--cv-fg-muted)]">
          <Paperclip aria-hidden className="size-[var(--cv-icon)] shrink-0" />
          <span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">{files}</span>
        </p> : null}
        {!row.restorable ? <p className="mt-1 text-xs text-[var(--cv-fg-muted)]">{t("archive.list.row.projectUnavailable")}</p> : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        title={t("archive.list.unarchive")}
        aria-label={row.namesake ? [action, identity].join(" · ") : action}
        aria-busy={input.restoring}
        disabled={input.pending || !row.restorable}
        onClick={input.onUnarchive}
      >
        <ArchiveRestore className="size-[var(--cv-icon)]" />
      </Button>
    </article>
  )
}
