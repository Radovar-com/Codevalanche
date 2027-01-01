"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import {
  CodevalancheStudioBrowserConsentBanner,
  CodevalancheStudioBrowserDataPanel,
  CodevalancheStudioBrowserTabStrip,
  CodevalancheStudioBrowserToolbar,
} from "@/app/studio/_components/CodevalancheStudioBrowserPanelView"
import { CodevalancheStudioSideChatPaneHeader } from "@/app/studio/_components/CodevalancheStudioPaneContent"
import { CodevalancheStudioPaneHeader } from "@/app/studio/_components/CodevalancheStudioPaneChrome"
import { CodevalancheStudioPaneConversationPicker } from "@/app/studio/_components/CodevalancheStudioPaneConversationPicker"
import { CodevalancheStudioSideChatBridgeControls, CodevalancheStudioSideChatPending } from "@/app/studio/_components/CodevalancheStudioSideChatPanel"
import { CodevalancheStudioTerminalDisplayMenu, CodevalancheStudioTerminalEmptyState, CodevalancheStudioTerminalPaneHeader, terminalSessionDomSuffix } from "@/app/studio/_components/CodevalancheStudioTerminalDisplayMenu"
import { buildCodevalancheUserBrowserAddressSuggestions, normalizeCodevalancheUserBrowserAddressInput } from "@/app/studio/_components/codevalancheStudioUserBrowserSuggestions"
import { moveCodevalancheUserBrowserTab } from "@/app/studio/_components/codevalancheStudioUserBrowserTabsModel"
import { StudioPanelLoadingState } from "@/app/studio/_components/StudioPanelLoadingState"
import { getStudioPanelDescriptor } from "@/app/studio/_components/studioPanelRegistry"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import type { CodevalancheUserBrowserTab } from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts"
import type { CodevalancheDesktopBrowserConsentKind } from "@/lib/desktop/codevalancheDesktopBrowserConsent"
import type { CodevalancheDesktopBrowserHistoryEntry } from "@/lib/desktop/codevalancheDesktopBrowserDataStore"
import type { CodevalancheDesktopTerminalDisplaySettings } from "@/lib/desktop/settings/index.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaLifecycleCopy } from "@/lib/localization/codevalancheVitrinaLifecycleCopy"
import { CodevalancheVitrinaFilePaneExamples, CodevalancheVitrinaPaneSample } from "./CodevalancheVitrinaFilePaneExamples"
import { CodevalancheVitrinaProjectPanelExample } from "./CodevalancheVitrinaProjectPanelExample"

const HOME: CodevalancheUserBrowserTab = { id: "vitrina-browser-home", kind: "web", url: "", title: "", faviconUrl: null }
const DEMO_ORIGIN = "https://example.com"
const DEMO_DATE = "2026-11-01T12:00:00.000Z"
const noAction = () => {}

function BrowserPreview({ controls }: { controls: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const nextId = useRef(1)
  const [tabs, setTabs] = useState([HOME])
  const [active, setActive] = useState(HOME.id)
  const [address, setAddress] = useState<string | null>(null)
  const [focused, setFocused] = useState(false)
  const [showFullUrl, setShowFullUrl] = useState(false)
  const [drawer, setDrawer] = useState<"history" | "downloads" | null>(null)
  const [history, setHistory] = useState<readonly CodevalancheDesktopBrowserHistoryEntry[]>([])
  const clipboard = useRef("")
  const [consent, setConsent] = useState<CodevalancheDesktopBrowserConsentKind | null>(null)
  const [notice, setNotice] = useState("")
  const committed = tabs.find(tab => tab.id === active)?.url ?? ""
  const suggestions = address?.trim() ? buildCodevalancheUserBrowserAddressSuggestions({ query: address, tabs, activeTabId: active, recentHistory: history }) : []

  const select = (id: string, available = tabs) => {
    setActive(id)
    setAddress(null)
    if (!available.some(tab => tab.id === id)) setDrawer(null)
    setNotice("")
  }
  const add = (kind: CodevalancheUserBrowserTab["kind"] = "web") => {
    const tab = { ...HOME, id: `vitrina-browser-${nextId.current++}`, kind }
    setTabs(current => [...current, tab])
    select(tab.id, [tab])
  }
  const close = (id: string) => {
    const remaining = tabs.filter(tab => tab.id !== id)
    setTabs(remaining.length ? remaining : [HOME])
    if (active === id) select(remaining[0]?.id ?? HOME.id, remaining)
  }
  function navigate(value: string) {
    const url = normalizeCodevalancheUserBrowserAddressInput(value)
    setAddress(null)
    setTabs(current => current.map(tab => tab.id === active ? { ...tab, url, title: url } : tab))
    if (url) setHistory(current => [{ workspaceId: "vitrina", url, title: url, visitedAt: DEMO_DATE,
      visitCount: 1 + (current.find(entry => entry.url === url)?.visitCount ?? 0) }, ...current.filter(entry => entry.url !== url)])
  }

  return <>
    <CodevalancheStudioBrowserTabStrip tabs={tabs} activeTabId={active} onSelectTab={select} onCloseTab={close}
      onMoveTab={(id, target, position) => setTabs(current => [...moveCodevalancheUserBrowserTab({ tabs: current, activeTabId: active, version: 0 }, id, target, position).tabs])}
      onNewTab={() => add()} onNewFigmaTab={() => add("figma")} trailing={controls} />
    <CodevalancheStudioBrowserToolbar activeBrowserUrl={committed} committedBrowserUrl={committed}
      displayedBrowserAddress={address ?? (showFullUrl ? committed : committed.replace(/^https?:\/\//u, ""))}
      canReload={Boolean(committed)} canGoBack={false} canGoForward={false} isActiveBrowserUrlLocal={false} isCapturingScreenshot={false}
      inspectorMode={null} annotationBlockedReason={t("studio.remaining.screenshotEvidenceIsLocalPreviewOnly")}
      suggestions={suggestions} showSuggestions={focused && suggestions.length > 0}
      problemsBadge={{ count: 0, severity: null, total: 0 }} isProblemsPanelOpen={false}
      onAddressChange={setAddress} onAddressFocusChange={setFocused} onNavigateAddress={event => {
        if (event.key === "Escape") { setAddress(null); return }
        if (event.key !== "Enter") return
        event.preventDefault()
        navigate(address ?? committed)
      }}
      onToggleProblems={noAction} onBack={noAction} onForward={noAction} onReload={() => navigate(committed)}
      onChooseSuggestion={suggestion => suggestion.tabId ? select(suggestion.tabId) : navigate(suggestion.url)}
      onTakeScreenshot={noAction} onToggleAnnotate={() => setNotice(t("studio.remaining.screenshotEvidenceIsLocalPreviewOnly"))}
      onCopyLink={() => { clipboard.current = committed }} onOpenExternally={() => setConsent("open_website")} onNewTab={() => add()}
      showFullUrl={showFullUrl} onToggleFullUrl={() => setShowFullUrl(current => !current)}
      onShowHistory={() => setDrawer("history")} onShowDownloads={() => setDrawer("downloads")} />
    {drawer && <CodevalancheStudioBrowserDataPanel mode={drawer} history={history} downloads={[]}
      onOpenUrl={url => { navigate(url); setDrawer(null) }}
      onRemoveHistoryEntry={entry => setHistory(current => current.filter(item => item.url !== entry.url))}
      onClose={() => setDrawer(null)} />}
    {notice && <p role="status" className="p-3 text-platform-caption text-[var(--cv-fg-muted)]">{notice}</p>}
    <div className="flex flex-wrap gap-2 p-3">
      <Button variant="outline" size="sm" onClick={() => setConsent("download")}>{t("studio.onboarding.models.action.download")}</Button>
    </div>
    {consent && <CodevalancheStudioBrowserConsentBanner key={consent} request={{
      id: consent, kind: consent, workspaceId: "vitrina", origin: DEMO_ORIGIN,
      url: consent === "download" ? `${DEMO_ORIGIN}/report.pdf` : committed,
      filename: "report.pdf", requestedAt: DEMO_DATE, expiresAt: null,
      askWhereToSave: consent === "download", defaultDirectory: "C:/Downloads", runKey: null,
    }} isAnswering={false} onDecide={() => setConsent(null)} />}
  </>
}

function TerminalPreview({ controls }: { controls: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const [display, setDisplay] = useState<CodevalancheDesktopTerminalDisplaySettings>({
    cursorStyle: "block", cursorBlink: false, copyOnSelect: false, scrollbackLines: 5000,
  })
  const serial = useRef(0)
  const [sessions, setSessions] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const sessionHeading = t("studio.activity.terminal")
  const labels = sessions.map((sessionId, index) => ({
    sessionId, cwd: "/vitrina", label: index === 0 ? sessionHeading : t("studio.terminal.sessionOrdinal", { shell: sessionHeading, index: index + 1 }),
  }))
  const activeLabel = labels.find(session => session.sessionId === selected)?.label
  const tabPanel = sessions.length > 1 && selected ? terminalSessionDomSuffix(selected) : null

  function add() {
    const id = String(++serial.current)
    setSessions(current => [...current, id])
    setSelected(id)
  }
  function close(id: string) {
    const remaining = sessions.filter(session => session !== id)
    setSessions(remaining)
    if (selected === id) setSelected(remaining[0] ?? null)
  }
  return <>
    <CodevalancheStudioTerminalPaneHeader sessions={labels} activeSessionId={selected} onOpen={add} onSelect={setSelected} onClose={close} controls={<>
      <CodevalancheStudioTerminalDisplayMenu display={display} updateDisplay={patch => setDisplay(current => ({ ...current, ...patch }))}>
        {selected && activeLabel ? <>
          <DropdownMenuItem onSelect={() => close(selected)}>{t("studio.terminal.closeSession", { session: activeLabel })}</DropdownMenuItem>
          <DropdownMenuSeparator />
        </> : null}
      </CodevalancheStudioTerminalDisplayMenu>
      {controls}
    </>} />
    {selected ? <div className="min-h-32"
      id={tabPanel ? `codevalanche-pty-panel-${tabPanel}` : undefined} role={tabPanel ? "tabpanel" : undefined}
      aria-labelledby={tabPanel ? `codevalanche-pty-tab-${tabPanel}` : undefined}>
      <StudioPanelLoadingState descriptor={getStudioPanelDescriptor("terminal")} />
    </div> : <div className="relative min-h-32"><CodevalancheStudioTerminalEmptyState onNewSession={add} /></div>}
  </>
}

function SideChatPreview({ controls }: { controls: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const serial = useRef(2)
  const [tabs, setTabs] = useState(["side-1", "side-2"])
  const [selected, setSelected] = useState<string | null>("side-1")
  const [unread, setUnread] = useState(() => new Set(["side-2"]))
  const [phase, setPhase] = useState<"error" | "loading" | "ready">("error")
  const [bridgeNotice, setBridgeNotice] = useState<string | null>(null)
  useEffect(() => {
    if (phase !== "loading") return
    const timer = setTimeout(() => setPhase("ready"), 450)
    return () => clearTimeout(timer)
  }, [phase])
  function select(id: string) {
    setSelected(id)
    setBridgeNotice(null)
    setUnread(previous => new Set([...previous].filter(tab => tab !== id)))
  }
  return <>
    <CodevalancheStudioSideChatPaneHeader controls={controls} tabs={tabs} activeId={selected} unread={unread} onSelect={select}
      onAdd={() => {
        const id = `side-${++serial.current}`
        setTabs(current => [...current, id])
        select(id)
      }}
      onClose={id => {
        const remaining = tabs.filter(tab => tab !== id)
        setTabs(remaining)
        if (id === selected) setSelected(remaining[0] ?? null)
      }} />
    {selected && phase === "ready" ? <CodevalancheStudioSideChatBridgeControls
      sourceTitle={t("studio.coordinator.title")} forkedAt={null} notice={bridgeNotice}
      onReadMain={() => setBridgeNotice(t("studio.panes.sideChat.mainUpdateNone"))}
      onSendToMain={() => setBridgeNotice(t("studio.panes.sideChat.nothingToSend"))} />
      : selected ? <CodevalancheStudioSideChatPending error={phase === "error" ? t("studio.sideChat.loadFailed") : null}
        onRetry={() => setPhase("loading")} /> : null}
  </>
}

function ProjectTaskPickerPreview() {
  const { t } = useCodevalancheStudioLocalization()
  const rows = [
    { id: "coordinator", title: t("studio.coordinator.title") },
    { id: "task", title: "README.md" },
  ]
  const [selected, setSelected] = useState(rows[0].id)
  return <CodevalancheStudioPaneHeader controls={null}>
    <CodevalancheStudioPaneConversationPicker title={rows.find(row => row.id === selected)?.title ?? rows[0].title}
      currentId={selected} rows={rows} stateOf={id => id === "task" ? "working" : "idle"} onChoose={setSelected} />
  </CodevalancheStudioPaneHeader>
}

function PanelSample({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <Card id={id} data-vitrina-example data-testid={id} padding="none"
    className="min-w-0 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))]">
    <h3 data-vitrina-example-title className="px-3 py-2 text-platform-label font-semibold">{title}</h3>
    {children}
  </Card>
}

export function CodevalancheVitrinaWorkspacePanesGallery() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaLifecycleCopy(translator.locale)
  return <section id="workspace-panes" aria-labelledby="vitrina-workspace-panes-title" className="grid min-w-0 gap-4">
    <h2 id="vitrina-workspace-panes-title" className="text-platform-title font-semibold">{copy.panels}</h2>
    <p className="text-platform-body text-[var(--cv-fg-muted)]">{copy.sample}</p>
    <div className="grid min-w-0 gap-3 xl:grid-cols-2">
      <CodevalancheVitrinaFilePaneExamples />
      <CodevalancheVitrinaPaneSample kind="browser" testId="vitrina-browser-pane" title={t("studio.panes.browser")} visibleTitle>
        {controls => <BrowserPreview controls={controls} />}
      </CodevalancheVitrinaPaneSample>
      <CodevalancheVitrinaPaneSample kind="terminal" testId="vitrina-terminal-pane" title={t("studio.panes.terminal")} visibleTitle>
        {controls => <TerminalPreview controls={controls} />}
      </CodevalancheVitrinaPaneSample>
      <CodevalancheVitrinaPaneSample kind="chat" testId="vitrina-side-chat-pane" title={t("studio.panes.sideChat")} visibleTitle>
        {controls => <SideChatPreview controls={controls} />}
      </CodevalancheVitrinaPaneSample>
      <CodevalancheVitrinaProjectPanelExample />
      <PanelSample id="vitrina-project-task-picker" title={t("studio.core.tasks")}><ProjectTaskPickerPreview /></PanelSample>
    </div>
  </section>
}
