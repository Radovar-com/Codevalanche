"use client"
import { isRecord } from "../../../../lib/isRecord.ts"
import { readConnectorTools, isPluginRegistryAction, readPluginReceipt, readPluginPageAfterAction, readPluginRegistry } from "../../../../lib/desktop/plugins/index.ts"
import { LoadingState, EmptyState, InlineError } from "@/components/ui/screen-states"

import { StartupIssue, readToolReceipt, checkTime, ToolDirectory } from "./CodevalancheSettingsMcpEvidence.tsx"
import { PluginDetailsDrawer, type GitHubReceipt } from "./CodevalancheDesktopSettingsPluginDetails.tsx"
import { CodevalancheVercelSettings } from "./CodevalancheVercelSettings.tsx"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

import type {
  CodevalancheDesktopSettingsPluginsSectionProps,
} from "@/lib/ui/settings/codevalancheDesktopPluginsSectionProps"

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { SimpleTooltip } from "@/components/ui/tooltip"
import { Download, FolderOpen, Info, Plus, RotateCcw } from "@/components/ui/icons"
import { SearchField } from "@/components/ui/search-field"
import { SegmentedControl } from "@/components/ui/segmented-control"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"
import { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS } from "@/lib/desktop/plugins/index.ts"
import { asCodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys.ts"
import { translateCodevalancheSettings as settingsT, translateCodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_GROUP_TITLE_TRAILING_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles.ts"
import { cn } from "@/lib/utils"
import { CodevalancheDesktopPluginIcon } from "./CodevalancheDesktopPluginIcons.tsx"
import { AddMcpDialog } from "./CodevalancheDesktopSettingsPluginsAddMcpDialog.tsx"
import {
  CODEVALANCHE_DESKTOP_PLUGINS_TABS,
  buildCodevalancheDesktopPluginToggleRequest,
  buildCodevalancheDesktopPluginsRows,
  buildCodevalancheDesktopPluginsImportReceipt,
  createCodevalancheDesktopPluginsLabels,
  createCodevalancheDesktopPluginsRowActions,
  createCodevalancheDesktopPluginsSnapshotFence,
  countCodevalancheDesktopPluginsEnabled,
  openCodevalancheDesktopConnectorSignInPage,
  readCodevalancheDesktopPluginsImportState,
  resolveCodevalancheDesktopConnectorFailureKey,
  resolveCodevalancheDesktopPluginsListToggleScope,
  resolveCodevalancheDesktopPluginsUnenforceableHarnesses,
  runCodevalancheDesktopConnectorDisconnect,
  runCodevalancheDesktopConnectorSignIn,
  type CodevalancheDesktopPluginsRow,
  type CodevalancheDesktopPluginsSettingsSection,
  type CodevalancheDesktopPluginsSnapshot,
  type CodevalancheDesktopPluginsImportReceipt,
  type CodevalancheDesktopPluginsTab,
} from "./codevalancheDesktopPluginsSectionModel.ts"

const CODEVALANCHE_PLUGINS_SETTINGS_TEST_ID = "codevalanche-plugins-settings"

import { type ConnectorAction, changeConnector, changePlugins, listPlugins, pluginScope, pluginsRoute as PLUGINS_ROUTE } from "../../../../lib/generated/contracts/workspace-routes/plugin-operations.ts"
const fetchPlugins = requestCodevalancheRoute // resolves the current global fetch at call time, with stable effect identity
/** Lane O: in-app sign-in for hosted services (Connect / wait / cancel / disconnect). */

const translatePluginsKey = (key: string, values?: Readonly<Record<string, string | number>>) =>
  settingsT(asCodevalancheSettingsTranslationKey(key), values)

const {
  tabLabel,
  availabilityLabel,
  kindLabel,
  connectorStatusText,
  connectorActionLabel,
  settingsStateLabel,
} = createCodevalancheDesktopPluginsLabels(translatePluginsKey, CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS)

export function CodevalancheDesktopSettingsPluginsSection(input: CodevalancheDesktopSettingsPluginsSectionProps) {
  const tabPrefix = useId()
  const fetchImpl = input.fetchImpl ?? fetchPlugins
  const workspaceId = input.workspaceId || null
  const initial = input.initialSnapshot?.workspaceId === workspaceId ? input.initialSnapshot : null
  const [storedSnapshot, setSnapshot] = useState<CodevalancheDesktopPluginsSnapshot | null>(initial)
  const snapshot = storedSnapshot?.workspaceId === workspaceId ? storedSnapshot : null
  /** The last read of the list: still running, and whether what is on screen may be changed. */
  const [{ loading, readOnly: registryReadOnly }, setRead] = useState({ loading: !initial, readOnly: false })
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | CodevalancheDesktopPluginsImportReceipt | GitHubReceipt | null>(null)
  const [tab, setTab] = useState<CodevalancheDesktopPluginsTab>("plugins")
  const [query, setQuery] = useState("")
  const [checkingSources, setCheckingSources] = useState(false)
  const [googleRow, setGoogleRow] = useState<CodevalancheDesktopPluginsRow | null>(null)
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null)
  const [busyRowId, setBusyRowId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  // Import changes how every later Claude Code run launches: explained and confirmed first (audit B, D6), undo too.
  const [importDialog, setImportDialog] = useState<"import" | "undo" | null>(null)
  const setImportConfirmOpen = (open: boolean) => setImportDialog(open ? "import" : null)
  const setUndoConfirmOpen = (open: boolean) => setImportDialog(open ? "undo" : null)
  // Remove deletes the row and its settings; Disconnect signs the service out. Both ask first, naming the plugin.
  const [pendingRowAction, setPendingRowAction] = useState<{ scope: string; kind: "remove" | "disconnect"; row: CodevalancheDesktopPluginsRow } | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  // A refused add is shown inside the dialog: the section's alert sits behind the modal.
  const [addError, setAddError] = useState<string | null>(null)
  const [addNotice, setAddNotice] = useState<string | null>(null)
  const [showDirectory, setShowDirectory] = useState(false)
  // One controller owns the active sign-in, including a pending long poll.
  const [connecting, setConnecting] = useState<{ connectorId: string; name: string; pendingId: string | null } | null>(null)
  const connectingRef = useRef<{ connectorId: string; pendingId: string | null } | null>(null)
  const signIn = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      signIn.current?.abort()
    }
  }, [])

  const workspaceQuery = pluginScope(workspaceId)

  const loadGeneration = useRef(0)
  const loadScope = useRef(workspaceQuery)
  loadScope.current = workspaceQuery
  // BUG-P28: answers publish in request order and per scope only.
  const [fence] = useState(createCodevalancheDesktopPluginsSnapshotFence)

  const load = useCallback(async () => {
    if (!mountedRef.current || loadScope.current !== workspaceQuery) return
    const generation = ++loadGeneration.current
    const ticket = fence.beginRead(workspaceQuery)
    const isCurrent = () => mountedRef.current && loadScope.current === workspaceQuery && loadGeneration.current === generation
    setRead(read => ({ ...read, loading: true }))
    setError(null)
    try {
      const response = await fetchImpl(...listPlugins(workspaceId))
      const result = await readPluginRegistry(response, workspaceId)
      if (!isCurrent() || !fence.publish(ticket)) return
      setRead(read => ({ ...read, readOnly: !result || result.incomplete }))
      if (!result || result.incomplete) setError(settingsT("settings.plugins.loadFailed"))
      if (result) setSnapshot(previous => result.incomplete && previous?.workspaceId === workspaceId ? previous : result.snapshot)
    } catch {
      if (isCurrent() && fence.publish(ticket)) {
        setRead(read => ({ ...read, readOnly: true }))
        setError(settingsT("settings.plugins.loadFailed"))
      }
    } finally {
      if (isCurrent()) setRead(read => ({ ...read, loading: false }))
    }
  }, [fence, fetchImpl, workspaceId, workspaceQuery])

  useEffect(() => {
    setQuery("")
    setSnapshot(initial)
    setRead(read => ({ ...read, readOnly: false }))
    setGoogleRow(null)
    setSelectedRowId(null)
    setNotice(null)
    setError(null)
    if (initial) {
      setRead(read => ({ ...read, loading: false }))
      return
    }
    void load()
    return () => { loadGeneration.current += 1 }
  }, [initial, load])
  /**
   * One registry mutation. Resolves null (nothing published or reported)
   * when the section unmounted or changed workspace meanwhile (BUG-P28).
   */
  const post = useCallback(async (body: Record<string, unknown>) => {
    const registryAction = isPluginRegistryAction(body.action)
    if (registryAction && registryReadOnly) throw new CodevalancheSettingsError("plugin_request_failed")
    const scope = workspaceQuery
    const ticket = fence.beginMutation(scope)
    const isCurrent = () => mountedRef.current && loadScope.current === scope
    try {
      const response = await fetchImpl(...changePlugins(workspaceId, body))
      // Sign-in and verification have their own receipts. Leave those operations to their owners.
      const payload = registryAction ? await readPluginReceipt(response, workspaceId, body)
        : await readPluginPageAfterAction(response, workspaceId)
      if (!isCurrent()) return null
      if (body.localScope && response.status === 409) void load()
      if (!response.ok || !payload || payload.ok !== true || payload.workspaceId !== workspaceId
        || !Array.isArray(payload.registry?.entries) || !Array.isArray(payload.catalog)) {
        throw new CodevalancheSettingsError(payload && "error" in payload && payload.error ? payload.error : "plugin_request_failed")
      }
      if (fence.publish(ticket)) setSnapshot(payload)
      else if (registryAction) return null
      return payload
    } catch (error) {
      if (!isCurrent()) return null
      throw error
    } finally {
      if (fence.endMutation(ticket) && isCurrent()) void load()
    }
  }, [fence, fetchImpl, input.workspaceId, load, registryReadOnly, workspaceId, workspaceQuery])

  const builtinComputerUse = input.builtinSettings?.computerUse ?? null
  const builtinBrowser = input.builtinSettings?.browser ?? null
  const rows = useMemo(() => buildCodevalancheDesktopPluginsRows({
    snapshot,
    tab,
    query,
    describeCatalog: (key) => settingsT(asCodevalancheSettingsTranslationKey(key)),
    builtinSettings: { computerUse: builtinComputerUse, browser: builtinBrowser },
  }), [snapshot, tab, query, builtinComputerUse, builtinBrowser])
  const importState = readCodevalancheDesktopPluginsImportState(snapshot)
  const openSettingsSection = (section: CodevalancheDesktopPluginsSettingsSection | null | undefined) => {
    if (section === "computerUse") input.onOpenComputerUse?.()
    else if (section === "browser") input.onOpenBrowser?.()
  }
  const canOpenSettingsSection = (section: CodevalancheDesktopPluginsSettingsSection | null | undefined) =>
    (section === "computerUse" && Boolean(input.onOpenComputerUse)) || (section === "browser" && Boolean(input.onOpenBrowser))
  const counts = countCodevalancheDesktopPluginsEnabled(snapshot, { computerUse: builtinComputerUse, browser: builtinBrowser }, tab)
  const selectedRow = useMemo(
    () => [...rows.installed, ...rows.directory].find((row) => row.rowId === selectedRowId) ?? null,
    [rows, selectedRowId],
  )

  const actionRowId = selectedRow?.rowId
  const rowAction = pendingRowAction?.scope === workspaceQuery && pendingRowAction.row.rowId === actionRowId ? pendingRowAction : null
  const hasGooglePeer = (id: string | undefined) => {
    const peer = id === "gmail" ? "google-drive" : id === "google-drive" ? "gmail" : null
    return peer !== null && snapshot?.connectors?.items?.some(item => item.connectorId === peer && item.state === "connected")
  }
  useEffect(() => { setPendingRowAction(null) }, [workspaceQuery, actionRowId])

  const { toggle, install, remove, importAll, undoImport } = createCodevalancheDesktopPluginsRowActions({
    workspaceId: input.workspaceId,
    post,
    buildToggleRequest: request => {
      const localScope = snapshot?.registry.entries.find(entry => entry.id === request.entryId)?.localScope
      const body = buildCodevalancheDesktopPluginToggleRequest(request)
      return localScope ? { ...body, localScope } : body
    },
    buildImportReceipt: buildCodevalancheDesktopPluginsImportReceipt,
    setBusyRowId,
    setImporting,
    setImportConfirmOpen,
    setUndoConfirmOpen,
    setSelectedRowId: (id) => {
      if (id) { setShowDirectory(false); setQuery("") }
      setSelectedRowId(id)
    },
    setError,
    setNotice,
    translate: translatePluginsKey,
  })

  const postConnector = useCallback(async (body: ConnectorAction, signal?: AbortSignal) => {
    const response = await fetchImpl(...changeConnector(body, signal))
    const answer: unknown = await response.json().catch(() => null)
    const payload = isRecord(answer) ? answer : {}
    return { ok: response.ok && payload.ok === true, payload, status: response.status, retryAfter: response.headers?.get("retry-after") }
  }, [fetchImpl])

  const connect = async (row: CodevalancheDesktopPluginsRow, google?: { googleClientId: string; googleClientSecret: string }) => {
    if (signIn.current) return
    if (row.catalog?.connect?.reason === "google_desktop" && !google) {
      setSelectedRowId(null)
      setGoogleRow(row)
      return
    }
    const controller = new AbortController()
    signIn.current = controller
    await runCodevalancheDesktopConnectorSignIn({
      row,
      signal: controller.signal,
      postConnector: (body, signal) => postConnector(google && body.action === "connect" ? { ...body, ...google } : body, signal),
      openSignInPage: openCodevalancheDesktopConnectorSignInPage,
      resolveFailureKey: resolveCodevalancheDesktopConnectorFailureKey,
      isMounted: () => mountedRef.current,
      hasActiveSignIn: () => Boolean(connectingRef.current),
      setConnectingState: (next) => {
        connectingRef.current = next ? { connectorId: next.connectorId, pendingId: next.pendingId } : null
        if (mountedRef.current) setConnecting(next)
      },
      setError,
      setNotice,
      reload: load,
      translate: translatePluginsKey,
      globalLike: typeof window === "undefined" ? null : window,
    })
    signIn.current = null
  }

  const cancelConnect = () => signIn.current?.abort()

  const disconnect = (row: CodevalancheDesktopPluginsRow) =>
    runCodevalancheDesktopConnectorDisconnect({
      row,
      postConnector,
      setBusyRowId,
      setError,
      setNotice,
      clearSelectedRow: () => setSelectedRowId(null),
      reload: load,
      translate: translatePluginsKey,
    })

  const askBeforeRowAction = (kind: "remove" | "disconnect", row: CodevalancheDesktopPluginsRow) => {
    setPendingRowAction({ scope: workspaceQuery, kind, row })
  }

  const confirmRowAction = () => {
    setPendingRowAction(null)
    if (!rowAction || loadScope.current !== rowAction.scope) return
    void (rowAction.kind === "remove" ? remove(rowAction.row) : disconnect(rowAction.row))
  }

  return (
    <section data-testid={CODEVALANCHE_PLUGINS_SETTINGS_TEST_ID} className="@container space-y-4" aria-busy={loading}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.navigation.tab.pluginsAndMcp")}</h2>
        <Button type="button" variant={showDirectory ? "outline" : "default"} size="sm"
          onClick={() => { setShowDirectory(!showDirectory); setQuery("") }} data-testid="codevalanche-directory-toggle"
          title={showDirectory ? undefined : settingsT("settings.plugins.browseDirectory")}>
          <FolderOpen className="size-[var(--cv-icon)]" aria-hidden="true" />
          {settingsT(showDirectory ? "settings.plugins.installedHeading" : "settings.plugins.catalogHeading")}
        </Button>
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl role="tablist" ariaLabel={settingsT("settings.plugins.title")} value={tab} onValueChange={(next) => { setTab(next); setQuery(""); setNotice(null) }}
          options={CODEVALANCHE_DESKTOP_PLUGINS_TABS.map(candidate => ({ value: candidate, label: tabLabel(candidate), testId: `codevalanche-plugins-tab-${candidate}`, id: `${tabPrefix}-${candidate}-tab`, controls: `${tabPrefix}-${candidate}-panel` }))} />
        <SearchField
          value={query}
          onValueChange={setQuery}
          placeholder={tab === "mcps" ? settingsT("settings.navigation.search.placeholder") : settingsT("settings.plugins.searchPlaceholder")}
          aria-label={tab === "mcps" ? [settingsT("settings.navigation.search.placeholder"), settingsT("settings.plugins.kind.mcp")].join(" · ") : settingsT("settings.plugins.searchPlaceholder")}
          className="order-last min-w-0 basis-full @sm:order-none @sm:flex-1"
          data-testid="codevalanche-plugins-search"
        />
        <div className="ms-auto flex items-center gap-1">
          {importing ? <span role="status" className="text-xs">{settingsT("settings.plugins.importing")}</span> :
            <SimpleTooltip label={settingsT("settings.plugins.importFromHarnesses")} suppressed={importDialog !== null}>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={settingsT("settings.plugins.importFromHarnesses")}
                onClick={() => setImportConfirmOpen(true)} data-testid="codevalanche-plugins-import">
                <Download className="size-[var(--cv-icon)]" aria-hidden="true" />
              </Button>
            </SimpleTooltip>}
          <SimpleTooltip label={settingsT("settings.plugins.addDialog.title")} suppressed={addOpen}>
            <Button type="button" variant="outline" size="icon-sm" aria-label={settingsT("settings.plugins.addDialog.title")}
              onClick={() => setAddOpen(true)} data-testid="codevalanche-plugins-add">
              <Plus className="size-[var(--cv-icon)]" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        </div>
      </div>
      {showDirectory && tab === "plugins" && snapshot?.catalog.some(item => item.installKind === "codex-plugin") ? (
        checkingSources ? <span role="status">{settingsT("settings.plugins.loading")}</span> :
        <Button type="button" variant="outline" size="sm" data-testid="check-codex-plugins" onClick={async () => {
          setCheckingSources(true)
          setError(null)
          setNotice(null)
          try {
            const result = await post({ action: "check_codex_plugins" })
            if (result?.codexAvailable) {
              setQuery("")
              setShowDirectory(true)
              const names = result.catalog.filter(item => result.codexAvailable?.includes(item.id)).map(item => item.name)
              setNotice(names.length
                ? [CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS.codex, ...names].join(" · ")
                : settingsT("settings.plugins.access.market"))
            }
          } catch { setError(settingsT("settings.plugins.access.market")) }
          finally { setCheckingSources(false) }
        }}>{settingsT("settings.plugins.access.check")}</Button>
      ) : null}

      {CODEVALANCHE_DESKTOP_PLUGINS_TABS.filter(candidate=>candidate!==tab).map(candidate=>(
        <div key={candidate} hidden role="tabpanel" id={`${tabPrefix}-${candidate}-panel`} aria-labelledby={`${tabPrefix}-${candidate}-tab`} />
      ))}
      <div role="tabpanel" id={`${tabPrefix}-${tab}-panel`} aria-labelledby={`${tabPrefix}-${tab}-tab`} className="space-y-3">
      {error ? <InlineError>{error}</InlineError> : null}
      {error && (!snapshot || registryReadOnly) && !loading ? (
        <Button type="button" size="sm" variant="outline" className="self-start" data-testid="codevalanche-plugins-retry" onClick={() => void load()}>
          {settingsT("common.refresh")}
        </Button>
      ) : null}
      {notice && typeof notice !== "string" && "login" in notice ? <div className="space-y-2">
        <p role="status" className="break-words text-sm text-[var(--cv-fg-secondary)]">{renderGitHubReceipt(notice)}</p>
        <ToolDirectory tools={notice.tools}/>
      </div> : notice ? <p role="status" className="text-sm text-[var(--cv-fg-secondary)]">{typeof notice === "string" ? notice : <>
        {translateCodevalancheSettingsMessage(notice.summary)}
        {notice.warning ? <span className="block" data-testid="codevalanche-plugins-import-warning">{translateCodevalancheSettingsMessage(notice.warning)}</span> : null}
      </>}</p> : null}
      {connecting ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2"
          data-testid="codevalanche-plugins-connecting"
        >
          <p className="min-w-0 flex-1 text-sm text-[var(--cv-fg-secondary)]">
            {settingsT("settings.plugins.connector.inProgress", { name: connecting.name })}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!connecting.pendingId}
            onClick={() => void cancelConnect()}
            data-testid="codevalanche-plugins-connect-cancel"
          >
            {settingsT("common.cancel")}
          </Button>
        </div>
      ) : null}
      {loading && !snapshot ? <LoadingState label={settingsT("settings.plugins.loading")} /> : null}

      {snapshot ? (
        <fieldset disabled={registryReadOnly} className={SETTINGS_PAGE_CLASS}>
          {!showDirectory ? <PluginList
            onRefresh={() => void load()}
            heading={settingsT("settings.plugins.installedHeading")}
            summary={registryReadOnly ? undefined : settingsT("settings.plugins.enabledSummary", { enabled: counts.enabled, total: counts.total })}
            rows={rows.installed}
            emptyText={registryReadOnly ? settingsT("settings.plugins.loadFailed") : settingsT(query.trim() ? "settings.aiConnections.noResults" : "settings.plugins.empty")}
            busyRowId={busyRowId}
            onSelect={(row) => setSelectedRowId(row.rowId)}
            // D5: the switch acts at the scope it shows, so a click always
            // lands where the user put it.
            onToggle={(row, enabled) => {
              if (!row.entry) return
              void toggle(row, enabled, resolveCodevalancheDesktopPluginsListToggleScope(row.entry, input.workspaceId))
            }}
            onInstall={(row) => row.catalog?.connect?.state === "token" ? setSelectedRowId(row.rowId) : void install(row)}
            onOpenSettings={(row) => openSettingsSection(row.settingsSection)}
            canOpenSettings={(row) => canOpenSettingsSection(row.settingsSection)}
            onConnect={(row) => void connect(row)}
            connectingConnectorId={connecting?.connectorId ?? null}
            workspaceId={input.workspaceId}
            testId="codevalanche-plugins-installed"
          /> : (
            <PluginList
              onRefresh={() => void load()}
              heading={settingsT("settings.plugins.catalogHeading")}
              rows={rows.directory}
              emptyText={settingsT(registryReadOnly ? "settings.plugins.loadFailed" : "settings.aiConnections.noResults")}
              busyRowId={busyRowId}
              onSelect={(row) => setSelectedRowId(row.rowId)}
              onToggle={() => undefined}
              onInstall={(row) => row.catalog?.connect?.state === "token" ? setSelectedRowId(row.rowId) : void install(row)}
              onOpenSettings={() => undefined}
              canOpenSettings={() => false}
              onConnect={(row) => void connect(row)}
              connectingConnectorId={connecting?.connectorId ?? null}
              workspaceId={input.workspaceId}
              testId="codevalanche-plugins-directory"
            />
          )}
        </fieldset>
      ) : null}

      {importState !== "none" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--cv-fg-secondary)]" data-testid="codevalanche-plugins-import-state">
          <div className="flex min-w-0 flex-[1_1_16rem] items-start gap-2">
            {importState === "managing" ? (
              <Info className="mt-0.5 size-[var(--cv-icon)] shrink-0" aria-hidden="true"/>
            ) : null}
            <p>{settingsT(importState === "managing" ? "settings.plugins.claudeAuthority" : "settings.plugins.importedNotice")}</p>
          </div>
          <SimpleTooltip label={settingsT("settings.plugins.claudeAuthorityLater")} suppressed={importState !== "managing" || importDialog !== null}>
            <Button type="button" variant="ghost" size="sm" className="ms-auto" onClick={() => setUndoConfirmOpen(true)}
              disabled={importing} data-testid="codevalanche-plugins-undo-import">
              <RotateCcw className="size-[var(--cv-icon)]" aria-hidden="true" />
              {settingsT("settings.plugins.undoImport")}
            </Button>
          </SimpleTooltip>
        </div>
      ) : null}
      </div>
      <section className="space-y-2 border-t border-[var(--cv-border-subtle)] pt-4">
        <h2 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.vercel.services")}</h2>
        {input.connectedServices}
        <CodevalancheVercelSettings workspaceId={input.workspaceId} fetchImpl={input.fetchImpl}/>
      </section>

      {selectedRow ? (
        <PluginDetailsDrawer
          key={workspaceQuery + selectedRow.rowId}
          workspaceName={input.workspaceName}
          launch={snapshot?.launch}
          onRefresh={loading ? undefined : () => void load()}
          loadError={error}
          onVerifyLocal={selectedRow.entry?.localCheck && selectedRow.entry.localScope && workspaceId ? async signal => {
            const entry = selectedRow.entry!
            const response = await fetchImpl(PLUGINS_ROUTE, {
              method: "POST", signal,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "verify_local_mcp", workspaceId, entryId: entry.id,
                endpoint: entry.localCheck, localScope: entry.localScope, confirmed: true }),
            })
            if (signal.aborted || !mountedRef.current || loadScope.current !== workspaceQuery) return null
            if (response.status === 409) void load()
            if (!response.ok) return null
            const receipt = await response.json()
            return !signal.aborted && receipt?.ok === true && receipt.entryId === entry.id
              && receipt.workspaceId === workspaceId && receipt.localScope === entry.localScope
              ? readToolReceipt(receipt) : null
          } : undefined}
          onVerifyConnector={selectedRow.connector?.connectorId !== "supabase" && snapshot?.connectors?.items?.some(
            item => item.entryId === selectedRow.entry?.id && item.connectorId === selectedRow.connector?.connectorId,
          ) ? async connectorId => {
            const response = await fetchImpl(...changeConnector({ action: "verify", connectorId }))
            const result = await readConnectorTools(response)
            if (result.kind === "refused" && result.error === "needs_sign_in") return "needs_sign_in"
            return result.kind === "ok" ? readToolReceipt(result.value) : null
          } : undefined}
          onGitSignIn={snapshot?.gitSignInAvailable ? async () => (await post({ action: "sign_in_git" }))?.gitSignedIn === true : undefined}
          onCheckGitHub={async (body) => {
            setNotice(null)
            const result = await post(body) as { verification?: Omit<GitHubReceipt, "checkedAt"> } | null
            const receipt = result?.verification && readToolReceipt(result.verification)
            if (result?.verification?.login && receipt) {
              setSelectedRowId(null)
              setNotice({ ...result.verification, ...receipt })
              return true
            }
            return false
          }}
          row={selectedRow}
          unenforceable={selectedRow.entry
            ? resolveCodevalancheDesktopPluginsUnenforceableHarnesses(snapshot, selectedRow.entry)
            : []}
          workspaceId={input.workspaceId}
          busy={busyRowId === selectedRow.rowId}
          onClose={() => setSelectedRowId(null)}
          onEscapeKeyDown={event => {
            // The drawer can receive Escape while the portaled confirmation is the active dialog.
            if (!rowAction || event.defaultPrevented) return
            event.preventDefault()
            setPendingRowAction(null)
          }}
          onToggle={(enabled, scope) => void toggle(selectedRow, enabled, scope)}
          onInstall={() => void install(selectedRow)}
          onRemove={() => askBeforeRowAction("remove", selectedRow)}
          onOpenSettings={canOpenSettingsSection(selectedRow.settingsSection)
            ? () => openSettingsSection(selectedRow.settingsSection)
            : undefined}
          onConnect={() => void connect(selectedRow)}
          onDisconnect={() => askBeforeRowAction("disconnect", selectedRow)}
          connecting={Boolean(connecting)}
        />
      ) : null}

      {googleRow ? <Dialog open onOpenChange={open => { if (!open) setGoogleRow(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{googleRow.name} · {settingsT("settings.plugins.access.read")}</DialogTitle>
            <DialogDescription>{settingsT("settings.plugins.access.google")} · {settingsT("settings.plugins.access.all")}</DialogDescription>
          </DialogHeader>
          {hasGooglePeer(googleRow.connector?.connectorId ?? googleRow.catalog?.id)
            ? <p className="text-sm">{settingsT("settings.plugins.confirmDisconnect.googleConsent")}</p> : null}
          <form className="space-y-3" autoComplete="off" onSubmit={event => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            const googleClientId = String(data.get("clientId")).trim()
            const googleClientSecret = String(data.get("clientSecret")).trim()
            event.currentTarget.reset()
            setGoogleRow(null)
            void connect(googleRow, { googleClientId, googleClientSecret })
          }}>
            <GoogleDesktopImport/>
            <Input required autoComplete="off" name="clientId" data-testid="google-desktop-id" pattern="[a-zA-Z0-9._\-]+\.apps\.googleusercontent\.com" aria-label={settingsT("settings.plugins.access.clientId")} placeholder={settingsT("settings.plugins.access.clientId")}/>
            <Input required autoComplete="off" minLength={8} type="password" name="clientSecret" data-testid="google-desktop-secret" aria-label={settingsT("settings.plugins.access.clientSecret")} placeholder={settingsT("settings.plugins.access.clientSecret")}/>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={()=>void openCodevalancheDesktopConnectorSignInPage("https://developers.google.com/workspace/guides/configure-mcp-servers",window)}>{settingsT("settings.help.title")}</Button>
              <Button type="submit">{settingsT("settings.plugins.connector.signIn")}</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog> : null}
      <PluginsConfirmDialog
        open={importDialog === "import"}
        onOpenChange={setImportConfirmOpen}
        title={settingsT("settings.plugins.import.title")}
        paragraphs={[
          settingsT("settings.plugins.import.reads"),
          settingsT("settings.plugins.proof.permissions"),
          settingsT("settings.plugins.import.manages"),
          settingsT("settings.plugins.import.projects"),
          settingsT("settings.plugins.import.secrets"),
          settingsT("settings.plugins.import.undoable"),
        ]}
        confirmLabel={settingsT("settings.plugins.import.confirm")}
        onConfirm={() => void importAll()}
        testId="codevalanche-plugins-import-confirm"
        confirmTestId="codevalanche-plugins-import-confirm-go"
      />
      <PluginsConfirmDialog
        open={importDialog === "undo"}
        onOpenChange={setUndoConfirmOpen}
        title={settingsT("settings.plugins.undoImport.title")}
        paragraphs={importState === "managing"
          ? [settingsT("settings.plugins.claudeAuthorityLater"), settingsT("settings.plugins.undoImport.body")]
          : [settingsT("settings.plugins.undoImport.body")]}
        confirmLabel={settingsT("settings.plugins.undoImport")}
        onConfirm={() => void undoImport()}
        testId="codevalanche-plugins-undo-import-confirm"
        confirmTestId="codevalanche-plugins-undo-import-confirm-go"
      />

      <PluginsConfirmDialog
        open={rowAction !== null}
        onOpenChange={open => { if (!open) setPendingRowAction(null) }}
        title={settingsT(
          rowAction?.kind === "disconnect" ? "settings.plugins.confirmDisconnect.title" : "settings.plugins.confirmRemove.title",
          { name: rowAction?.row.name ?? "" },
        )}
        paragraphs={[settingsT(
          rowAction?.kind === "disconnect" ? "settings.plugins.confirmDisconnect.body" : "settings.plugins.confirmRemove.body",
          { name: rowAction?.row.name ?? "" },
        ), ...(rowAction?.kind === "disconnect" && hasGooglePeer(rowAction.row.connector?.connectorId)
          ? [settingsT("settings.plugins.confirmDisconnect.googleConsent")] : [])]}
        confirmLabel={rowAction?.kind === "disconnect" ? settingsT("common.disconnect") : settingsT("settings.plugins.details.remove")}
        destructive
        onConfirm={confirmRowAction}
        testId="codevalanche-plugins-row-action-confirm"
        confirmTestId="codevalanche-plugins-row-action-confirm-go"
      />

      <AddMcpDialog
        open={addOpen}
        onOpenChange={(open) => { setAddOpen(open); setAddError(null) }}
        error={addError}
        notice={addNotice}
        onSubmit={async (definition) => {
          setError(null)
          setAddError(null)
          // A locked system keyring asks the person for its password in its own
          // window; the server says when the save is waiting for that.
          let saving = true
          void fetchImpl(`${PLUGINS_ROUTE}?keyring=unlock-wait`)
            .then(response => response.json())
            .then((answer: { waitingForUnlock?: unknown }) => {
              if (saving && answer?.waitingForUnlock === true) setAddNotice(settingsT("settings.plugins.addDialog.keyringUnlockPending"))
            })
            .catch(() => { if (saving) setAddNotice(null) })
          try {
            const payload = await post({ action: "add_mcp", ...definition })
            if (!payload) return false
            const entryId = (payload as { entryId?: string }).entryId
            setTab("mcps")
            setQuery("")
            setShowDirectory(false)
            setAddOpen(false)
            if (entryId) setSelectedRowId(entryId)
            return true
          } catch (failure) {
            const reason = failure instanceof Error ? failure.message : ""
            // The secrets of a server live only in the system keyring: when it does not
            // answer or is missing, nothing was saved and the dialog says why.
            setAddError(reason === "plugin_already_exists" ? settingsT("settings.plugins.addDialog.nameTaken", { name: definition.name })
              : settingsT(reason === "plugins_body_too_large" ? "settings.plugins.addDialog.tooLarge"
                : reason === "secret_custody_service_timeout" ? "settings.plugins.addDialog.keyringTimeout"
                : reason === "secret_custody_service_unavailable" ? "settings.plugins.addDialog.keyringUnavailable"
                : reason === "secret_custody_unlock_timeout" ? "settings.plugins.addDialog.keyringUnlockTimeout"
                : reason === "secret_custody_unlock_dismissed" ? "settings.plugins.addDialog.keyringUnlockDismissed"
                : "settings.plugins.saveFailed"))
            return false
          } finally {
            saving = false
            setAddNotice(null)
          }
        }}
      />
    </section>
  )
}

function PluginList(input: {
  onRefresh: () => void
  heading: string
  summary?: string
  rows: readonly CodevalancheDesktopPluginsRow[]
  emptyText: string | null
  busyRowId: string | null
  onSelect: (row: CodevalancheDesktopPluginsRow) => void
  onToggle: (row: CodevalancheDesktopPluginsRow, enabled: boolean) => void
  onInstall: (row: CodevalancheDesktopPluginsRow) => void
  onOpenSettings: (row: CodevalancheDesktopPluginsRow) => void
  canOpenSettings: (row: CodevalancheDesktopPluginsRow) => boolean
  /** Lane O: Connect / Sign in again for a service that signs in from here. */
  onConnect?: (row: CodevalancheDesktopPluginsRow) => void
  connectingConnectorId?: string | null
  workspaceId: string | null
  testId: string
}) {
  if (input.rows.length === 0 && !input.emptyText) return null
  return (
    <div className={SETTINGS_GROUP_CLASS} data-testid={input.testId}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{input.heading}</h3>
        {input.summary ? <span className={SETTINGS_GROUP_TITLE_TRAILING_CLASS} data-testid="codevalanche-plugins-summary">{input.summary}</span> : null}
      </div>
      {input.rows.length === 0 ? (
        <EmptyState message={input.emptyText} actionLabel={settingsT("common.refresh")} onAction={input.onRefresh} />
      ) : (
        <ul className="divide-y divide-[var(--cv-border-subtle)] rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]">
          {input.rows.map((row) => (
            <li key={row.rowId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2" data-testid={`codevalanche-plugin-row-${row.rowId}`}>
              <Button variant="native" size="unstyled"
                type="button"
                className={cn("cv-interactive ui-hover-surface flex min-w-0 flex-[1_1_12rem] items-center gap-3 rounded-[var(--cv-radius-control)] text-start", PLATFORM_FOCUS_RING_CLASS)}
                onClick={() => input.onSelect(row)}
                aria-label={row.name}
              >
                <CodevalancheDesktopPluginIcon iconId={row.iconId} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="min-w-0 break-words text-sm font-medium text-[var(--cv-fg)] [overflow-wrap:anywhere]">{row.name}</span>
                    {row.kind === "builtin" ? <span className="text-platform-caption text-[var(--cv-fg-muted)]">{kindLabel(row.kind)}</span> : null}
                    {row.connector && row.toggle !== "not-installed" && (row.connector.state === "connected" || row.connector.state === "unavailable" || !input.onConnect || row.entry?.projectInScope === false) ? (
                      <span className="inline-flex items-center gap-1 text-platform-caption text-[var(--cv-fg-secondary)]"
                        data-testid={`codevalanche-plugin-connector-status-${row.rowId}`}>
                        {row.connector.state === "connected" ? <span className="size-1.5 rounded-full bg-[var(--cv-success)]" aria-hidden="true"/> : null}
                        {connectorStatusText(row.connector)}
                      </span>
                    ) : row.availability === "needs_auth" && !row.connector ? (
                      <span className="text-platform-caption text-[var(--cv-fg-secondary)]">{availabilityLabel(row.availability)}</span>
                    ) : null}
                    {input.workspaceId && typeof row.entry?.workspaceOverride === "boolean" ? (
                      <span className="rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-1.5 text-platform-caption text-[var(--cv-fg-secondary)]" data-testid={`codevalanche-plugin-workspace-badge-${row.rowId}`}>
                        {settingsT("settings.plugins.workspaceBadge")}
                      </span>
                    ) : null}
                  </span>
                  <span className="block truncate text-xs text-[var(--cv-fg-secondary)]">
                    {row.sourceLabel}
                    {row.description ? ` · ${row.description}` : ""}
                  </span>
                  {row.entry?.startupProblem ? <StartupIssue entry={row.entry} /> : null}
                </span>
              </Button>
              <RowAction
                row={row}
                busy={input.busyRowId === row.rowId}
                onToggle={(enabled) => input.onToggle(row, enabled)}
                onInstall={() => input.onInstall(row)}
                onOpenSettings={input.canOpenSettings(row) ? () => input.onOpenSettings(row) : undefined}
                {...(input.onConnect ? { onConnect: () => input.onConnect!(row) } : {})}
                connecting={Boolean(row.connector && input.connectingConnectorId === row.connector.connectorId)}
                anyConnecting={Boolean(input.connectingConnectorId)}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function RowAction(input: {
  row: CodevalancheDesktopPluginsRow
  busy: boolean
  onToggle: (enabled: boolean) => void
  onInstall: () => void
  onOpenSettings?: () => void
  onConnect?: () => void
  connecting?: boolean
  anyConnecting?: boolean
}) {
  const { row } = input
  if (row.entry?.projectInScope === false) {
    return <span className="text-xs text-[var(--cv-fg-secondary)]">{settingsT("settings.plugins.proof.outside")}</span>
  }
  if (row.connector && row.connector.state !== "connected" && input.onConnect) {
    // Lane O: one button — Connect in the directory, Sign in (again) on an
    // installed row whose sign-in is missing or no longer accepted.
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="ms-auto h-auto max-w-full whitespace-normal py-1.5"
        disabled={input.busy || Boolean(input.anyConnecting)}
        onClick={input.onConnect}
        data-testid={`codevalanche-plugin-connect-${row.connector.connectorId}`}
      >
        {connectorActionLabel(row, Boolean(input.connecting))}
      </Button>
    )
  }
  if (row.toggle === "settings-managed") {
    // D2: no switch of its own. The state shown is the one READ from the page
    // that owns it (or none when that is not known), and the control is the
    // way to that page.
    const state = settingsStateLabel(row.settingsState)
    return (
      <span className="ms-auto flex flex-wrap items-center justify-end gap-2">
        {state ? (
          <span className="text-xs text-[var(--cv-fg-secondary)]" data-testid={`codevalanche-plugin-settings-state-${row.rowId}`}>{state}</span>
        ) : null}
        {input.onOpenSettings ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={input.onOpenSettings}
            aria-label={settingsT("settings.plugins.openSettingsAria", { name: row.name })}
            data-testid={`codevalanche-plugin-open-settings-${row.rowId}`}
          >
            {settingsT("settings.plugins.openSettings")}
          </Button>
        ) : null}
      </span>
    )
  }
  if (row.toggle === "not-installed") {
    const catalog = row.catalog
    if (!catalog || catalog.availability === "coming_soon" || catalog.availability === "not_available_on_windows") {
      return <span className="text-xs text-[var(--cv-fg-muted)]">{availabilityLabel(row.availability)}</span>
    }
    // Owner, 17 Oct 2026: a marketplace plugin installs from here, with the
    // harness's own installer, like a server does.
    if (catalog.installKind === "mcp-http" || catalog.installKind === "claude-plugin" || catalog.installKind === "codex-plugin") {
      return (
        <Button type="button" size="sm" variant="outline" disabled={input.busy} onClick={input.onInstall} data-testid={`codevalanche-plugin-install-${catalog.id}`}>
          {settingsT(catalog.connect?.state === "token" ? "settings.plugins.connector.connect" : "settings.plugins.install")}
        </Button>
      )
    }
    return <span className="text-xs text-[var(--cv-fg-muted)]">{availabilityLabel(row.availability)}</span>
  }
  // A row Codevalanche cannot switch (the harness owns it, or it is always on)
  // reads as its state, not as a switch that never moves; the note says where.
  if (row.toggle !== "editable") {
    return (
      <span className="text-xs text-[var(--cv-fg-secondary)]" data-testid={`codevalanche-plugin-state-${row.rowId}`}>
        {settingsT(row.effectiveEnabled ? "settings.plugins.state.on" : "settings.plugins.state.off")}
      </span>
    )
  }
  return (
    <Switch
      checked={row.effectiveEnabled}
      disabled={input.busy}
      aria-label={settingsT("settings.plugins.toggleAria", { name: row.name })}
      onCheckedChange={(checked) => input.onToggle(checked)}
      data-testid={`codevalanche-plugin-toggle-${row.rowId}`}
    />
  )
}

function GoogleDesktopImport() {
  const [invalid, setInvalid] = useState(false)
  const generation = useRef(0)
  return <div className="space-y-1">
    <label className="block text-xs text-[var(--cv-fg-secondary)]">
      {settingsT("settings.plugins.access.googleJson")}
      <Input type="file" accept=".json,application/json" data-testid="google-desktop-json"
        onChange={async event => {
          const field = event.currentTarget
          const form = field.form
          const file = field.files?.[0]
          if (!form || !file) return
          const ticket = ++generation.current
          const id = form.elements.namedItem("clientId") as HTMLInputElement
          const secret = form.elements.namedItem("clientSecret") as HTMLInputElement
          id.value = secret.value = field.value = ""
          setInvalid(false)
          try {
            if (file.size > 65536) throw new Error()
            const data = JSON.parse(await file.text())?.installed
            if (ticket !== generation.current || !form.isConnected || id.value || secret.value) return
            // Only the two desktop fields are accepted. Endpoints are always native constants.
            if (typeof data?.client_id !== "string" || !/^[\w.-]+\.apps\.googleusercontent\.com$/u.test(data.client_id)
              || data.client_id.length > 256 || typeof data.client_secret !== "string"
              || !/^[!-~]{8,512}$/u.test(data.client_secret)) throw new Error()
            id.value = data.client_id
            secret.value = data.client_secret
          } catch {
            if (ticket === generation.current && form.isConnected) setInvalid(true)
          }
        }}/>
    </label>
    {invalid ? <p role="alert" data-testid="google-invalid-json">{settingsT("settings.plugins.access.google")}</p> : null}
  </div>
}

function renderGitHubReceipt(result: GitHubReceipt) {
  return [settingsT("settings.plugins.proof.received"), checkTime(result.checkedAt), settingsT("settings.plugins.connector.status.connectedAs", { account: result.login }), result.repository,
    typeof result.push === "boolean" ? settingsT(result.push ? "settings.plugins.access.push" : "settings.plugins.access.read") : null,
    settingsT("settings.plugins.details.tools") + " " + result.toolCount, result.testedTool === "get_me" ? "✓ get_me" : null].filter(Boolean).join(" · ")
}

/**
 * A plain confirmation: what is about to happen, in the user's words, then
 * Cancel or go. Used before Import and before Undo import, the two actions
 * that change how every later run is launched, and before a plugin is removed
 * or a service disconnected (`destructive` styles the go button as such).
 */
export function PluginsConfirmDialog(input: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  paragraphs: readonly string[]
  confirmLabel: string
  onConfirm: () => void
  testId: string
  confirmTestId: string
  destructive?: boolean
}) {
  return (
    <Dialog open={input.open} onOpenChange={input.onOpenChange}>
      <DialogContent closeLabel={settingsT("common.close")} className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto [overflow-wrap:anywhere] sm:max-w-[calc(var(--cv-u)*520)]" data-testid={input.testId}>
        <DialogHeader>
          <DialogTitle>{input.title}</DialogTitle>
          <DialogDescription>{input.paragraphs[0]}</DialogDescription>
        </DialogHeader>
        {input.paragraphs.length > 1 ? (
          <ul className="list-disc space-y-2 pl-4 text-sm text-[var(--cv-fg-secondary)]">
            {input.paragraphs.slice(1).map((paragraph) => <li key={paragraph}>{paragraph}</li>)}
          </ul>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => input.onOpenChange(false)}>{settingsT("common.cancel")}</Button>
          <Button type="button" className="h-auto whitespace-normal py-2" variant={input.destructive ? "destructive" : "default"} onClick={input.onConfirm} data-testid={input.confirmTestId}>
            {input.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { PluginDetailsDrawer, PluginList as CodevalancheSettingsPluginList }
