"use client"
import { InlineAlertSurface } from "@/components/ui/dialog"
import { EmptyState, ErrorState } from "@/components/ui/screen-states"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { AppWindow, Download, Earth as Globe2, History, Plus, ShieldQuestion, Trash2, X } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Banner } from "@/components/ui/banner"
import { pageTabFaceClassName } from "@/components/ui/chip-styles"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { StatusPill } from "@/components/ui/status"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { isSecondSignIn } from "./codevalancheStudioUserBrowserTabsModel"
import type { CodevalancheUserBrowserTab } from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import type { CodevalancheDesktopBrowserConsentDecision, CodevalancheDesktopBrowserConsentRequest } from "@/lib/desktop/codevalancheDesktopBrowserConsent.ts"
import type { CodevalancheDesktopBrowserDownloadEntry, CodevalancheDesktopBrowserHistoryEntry } from "@/lib/desktop/codevalancheDesktopBrowserDataStore.ts"
import { CodevalancheFigmaLogo } from "./CodevalancheFigmaLogo"
import { isCodevalancheStudioLocalBrowserUrl } from "./CodevalancheStudioBrowserPanelModel"
import { useCodevalancheStudioBrowserTabDrag } from "./useCodevalancheStudioBrowserTabDrag"
import type { CodevalancheBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import { browserAgentTabDescription, CodevalancheStudioBrowserAgentMark } from "./CodevalancheStudioBrowserAgentMark"
import { CODEVALANCHE_STUDIO_BROWSER_FIGMA_NAME, formatCodevalancheStudioBrowserFigmaTabLabel, isCodevalancheStudioBrowserFigmaTab, listCodevalancheStudioBrowserNewTabMenuEntries } from "./codevalancheStudioBrowserNewTabMenu"
import { CodevalancheStudioPaneHeader } from "./CodevalancheStudioPaneChrome"
import { isCodevalancheBrowserAgentWaiting } from "./useCodevalancheStudioBrowserAgentActivity"
import { CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS } from "./CodevalancheStudioBrowserPanelOverlays"

// The browser tab strip, the consent banner and the data panel: moved out of the overlays module
// so the problems drawer stays importable on its own (diagnostics tests bundle only that).
function isRenderableCodevalancheBrowserFaviconUrl(value: string | null): value is string {
  if (!value) return false
  return /^https?:\/\//i.test(value) || /^data:image\//i.test(value)
}

/**
 * The icon of the page in a tab. A native tab is told its page's icon
 * (`faviconChanged`). The app preview is a frame, which tells nobody, so its
 * own local server is asked where every site keeps one; no other address is.
 */
function browserTabIconUrl(tab: CodevalancheUserBrowserTab): string | null {
  if (isRenderableCodevalancheBrowserFaviconUrl(tab.faviconUrl)) return tab.faviconUrl
  return tab.kind === "preview" && isCodevalancheStudioLocalBrowserUrl(tab.url) ? new URL("/favicon.ico", tab.url).href : null
}

function BrowserTabIcon({ tab }: { tab: CodevalancheUserBrowserTab }) {
  const url = browserTabIconUrl(tab)
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)
  if (tab.loading) return <Spinner size="sm" className="text-[var(--cv-fg-muted)] motion-reduce:animate-none" aria-hidden />
  if (isCodevalancheStudioBrowserFigmaTab(tab)) return <CodevalancheFigmaLogo className="h-3.5 w-2.5" />
  if (url && url !== brokenUrl) {
    return <img alt="" src={url} draggable={false} onError={() => setBrokenUrl(url)} className="size-[var(--cv-icon)] object-contain" />
  }
  return <Globe2 className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
}

function formatCodevalancheStudioBrowserTabLabel(tab: CodevalancheUserBrowserTab): string {
  const figmaLabel = formatCodevalancheStudioBrowserFigmaTabLabel(tab)
  if (figmaLabel) return figmaLabel
  if (tab.title) return tab.title
  if (tab.kind === "preview") return studioT("studio.remaining.workspacePreview")
  if (tab.url) return tab.url.replace(/^https?:\/\//, "")
  return studioT("studio.remaining.newTab")
}

export function CodevalancheStudioBrowserTabStrip(input: {
  tabs: readonly CodevalancheUserBrowserTab[]
  activeTabId: string | null
  activities?: readonly CodevalancheBrowserAgentActivity[]
  waitingRunIds?: readonly string[]
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  /** Absent: the tabs keep their places. */
  onMoveTab?: (tabId: string, targetId: string, position: "before" | "after") => void
  /** False for a tab with a place of its own (the app preview, another conversation's tab). */
  canMoveTab?: (tabId: string) => boolean
  onNewTab: () => void
  onSecondSignIn?: () => void
  /** + → Figma (22 Oct 2026). */
  onNewFigmaTab?: () => void
  /** + → the app preview; absent while no preview runs. */
  onOpenPreviewTab?: () => void
  /** Right-aligned panel controls (expand, terminal, close), from the side panel. */
  trailing?: ReactNode
}) {
  const newTabMenuEntries = listCodevalancheStudioBrowserNewTabMenuEntries({ previewRunning: Boolean(input.onOpenPreviewTab) })
  const showSessions = input.tabs.some(tab => isSecondSignIn(tab.id))
  const activeChip = useRef<HTMLDivElement>(null)
  const closing = useRef<HTMLButtonElement>(null)
  const [said, say] = useState("")
  const drag = useCodevalancheStudioBrowserTabDrag({
    tabIds: input.tabs.map(tab => tab.id),
    movableIds: input.tabs.flatMap(tab => tab.kind !== "preview" && (input.canMoveTab?.(tab.id) ?? true) ? [tab.id] : []),
    onMove: input.onMoveTab,
    onMoved(id, place) {
      const tab = input.tabs.find(candidate => candidate.id === id)
      if (tab) say(studioT("studio.boards.sectionMoved", { name: formatCodevalancheStudioBrowserTabLabel(tab), position: place + 1, count: input.tabs.length }))
    },
  })
  useLayoutEffect(() => {
    activeChip.current?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [input.activeTabId])
  useLayoutEffect(() => {
    const trigger = closing.current
    if (!trigger || trigger.isConnected) return
    closing.current = null
    const chip = activeChip.current
    // PaneHeader falls back to the first control when the focused button disappears.
    // Follow the model's actual selection instead, unless the reader moved elsewhere.
    if (chip && (document.activeElement === document.body || document.activeElement === chip.parentElement?.querySelector("button"))) {
      chip.querySelector("button")?.focus()
    }
  }, [input.tabs])
  return (
    <CodevalancheStudioPaneHeader testId="codevalanche-browser-tab-strip" controls={input.trailing}>
      <div {...drag.row} className="cv-page-tabs flex min-w-0 items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none]"
        // A mouse wheel turns one way only: it walks along tabs that do not fit.
        onWheel={(event) => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY }}>
        {input.tabs.map((tab) => {
          const isActive = tab.id === input.activeTabId
          const session = showSessions && tab.kind === "web"
            ? studioT("studio.browser.sessionNumber", { number: isSecondSignIn(tab.id) ? 2 : 1 })
            : null
          const label = [session, formatCodevalancheStudioBrowserTabLabel(tab)].filter(Boolean).join(" · ")
          const activity = input.activities?.find(entry => entry.tabId === tab.id)
          const waiting = Boolean(activity && isCodevalancheBrowserAgentWaiting(activity, input.activities ?? [], input.waitingRunIds ?? []))
          const description = activity ? browserAgentTabDescription(activity, waiting) : null
          return (
            <div
              key={tab.id}
              {...drag.tab(tab.id)}
              ref={isActive ? activeChip : undefined}
              data-testid="codevalanche-browser-tab"
              data-active={isActive ? "true" : "false"}
              data-loading={tab.loading ? "true" : undefined}
              title={description || undefined}
              // The middle button closes a tab, as in every browser.
              onMouseDown={(event) => { if (event.button === 1) event.preventDefault() }}
              onAuxClick={(event) => { if (event.button === 1) input.onCloseTab(tab.id) }}
              className={pageTabFaceClassName(isActive)}
            >
              <span className="pointer-events-none absolute start-2 flex size-[var(--cv-icon)] items-center justify-center">
                <BrowserTabIcon tab={tab} />
                {activity ? <CodevalancheStudioBrowserAgentMark activity={activity} waiting={waiting} className="absolute -bottom-1 -end-1" /> : null}
              </span>
              <Button variant="native" size="unstyled"
                type="button"
                data-native-tab-id={tab.id}
                data-tab-face=""
                aria-keyshortcuts={input.onMoveTab ? "Alt+ArrowLeft Alt+ArrowRight" : undefined}
                onClick={() => input.onSelectTab(tab.id)}
                title={drag.dragging ? undefined : description || [tab.title, tab.url].filter(Boolean).join("\n") || studioT("studio.remaining.newTab")}
                aria-description={description || undefined}
                aria-busy={tab.loading || undefined}
                className="min-w-0 flex-1 self-stretch rounded-[inherit] ps-8 text-start text-[length:inherit] leading-[inherit] [font-weight:inherit]"
              >
                <span className="cv-clamp-fade-inline block overflow-hidden whitespace-nowrap">{label}</span>
              </Button>
              <Button variant="native" size="unstyled"
                type="button"
                aria-label={studioT("studio.remaining.closeBrowserTab", { title: label })}
                data-testid={PLAYLIST_TEST_IDS.browserTabClose}
                data-native-tab-id={tab.id}
                onBlur={event => { if (event.relatedTarget && closing.current === event.currentTarget) closing.current = null }}
                onClick={(event) => {
                  event.stopPropagation()
                  if (document.activeElement === event.currentTarget) closing.current = event.currentTarget
                  input.onCloseTab(tab.id)
                }}
                className={[
                  "me-1 grid size-5 shrink-0 place-items-center rounded-[var(--cv-radius-control)] transition-opacity ui-hover-surface",
                  isActive ? "opacity-70 hover:opacity-100" : "opacity-0 group-hover:opacity-70 focus-visible:opacity-100 [@media(hover:none)]:opacity-70",
                ].join(" ")}
              >
                <X className="size-[var(--cv-icon)]" />
              </Button>
            </div>
          )
        })}
      </div>
      <span className="sr-only" role="status">{said}</span>
      {input.onNewFigmaTab ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="native" size="unstyled"
              type="button"
              data-testid="codevalanche-browser-new-tab"
              aria-label={studioT("studio.remaining.newTab")}
              title={studioT("studio.remaining.newTab")}
              className="grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-secondary)] ui-hover-surface"
            >
              <Plus className="size-[var(--cv-icon)]" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={6} className="w-[calc(var(--cv-u)*240)]" data-testid="codevalanche-browser-new-tab-menu">
            {newTabMenuEntries.map((entry) => entry === "new_tab" ? (
              <DropdownMenuItem key={entry} data-testid="codevalanche-browser-new-tab-menu-new-tab" onSelect={input.onNewTab}>
                <Globe2 className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
                {studioT("studio.remaining.newTab")}
              </DropdownMenuItem>
            ) : entry === "figma" ? (
              <DropdownMenuItem key={entry} data-testid="codevalanche-browser-new-tab-menu-figma" onSelect={input.onNewFigmaTab}>
                <span className="grid size-[var(--cv-icon)] place-items-center"><CodevalancheFigmaLogo className="h-3.5 w-2.5" /></span>
                <span className="min-w-0 flex-1">{CODEVALANCHE_STUDIO_BROWSER_FIGMA_NAME}</span>
                <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.figma.menuHint")}</span>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem key={entry} data-testid="codevalanche-browser-new-tab-menu-preview" onSelect={input.onOpenPreviewTab}>
                <AppWindow className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
                {studioT("studio.figma.menuAppPreview")}
              </DropdownMenuItem>
            ))}
            {input.onSecondSignIn && (
              <DropdownMenuItem data-testid="codevalanche-browser-second-sign-in" onSelect={input.onSecondSignIn}>
                <span aria-hidden>②</span>{studioT("studio.remaining.secondSignIn")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-browser-new-tab"
          aria-label={studioT("studio.remaining.newTab")}
          title={studioT("studio.remaining.newTab")}
          onClick={input.onNewTab}
          className="grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-secondary)] ui-hover-surface"
        >
          <Plus className="size-[var(--cv-icon)]" />
        </Button>
      )}
    </CodevalancheStudioPaneHeader>
  )
}

/**
 * One consent prompt from the agent's browser (open a site, save a file). The
 * tool on the server is waiting on this answer, bounded by its own deadline;
 * an unanswered prompt blocks, so the banner only ever widens what the agent
 * may do. "Always" answers are remembered per site in Settings > Browser.
 */
export function CodevalancheStudioBrowserConsentBanner(input: {
  request: CodevalancheDesktopBrowserConsentRequest
  isAnswering: boolean
  onDecide: (decision: CodevalancheDesktopBrowserConsentDecision, saveDirectory: string | null) => void
}) {
  const [saveDirectory, setSaveDirectory] = useState(input.request.defaultDirectory)
  const isDownload = input.request.kind === "download"
  const message = isDownload
    ? studioT("studio.remaining.browserConsentDownload", { filename: input.request.filename, origin: input.request.origin })
    : studioT("studio.remaining.browserConsentOpenSite", { origin: input.request.origin })
  const directory = isDownload && input.request.askWhereToSave ? saveDirectory.trim() || null : null
  return (
    // An inline banner in the panel's flow, not a window-wide modal: the page
    // and its toolbar stay usable while the person decides. The safe answer
    // takes focus first, so Escape or Enter never grants access.
    <InlineAlertSurface
      initialFocus='[data-testid="codevalanche-browser-consent-block"]'
      focusKey={input.request.id}
      onEscape={input.isAnswering ? undefined : () => input.onDecide("block_once", null)}
      aria-label={message}
      data-testid="codevalanche-browser-consent-banner"
      className="shrink-0"
    >
      <Banner tone="warning" role="presentation" icon={isDownload ? <Download className="size-[var(--cv-icon)]" /> : <ShieldQuestion className="size-[var(--cv-icon)]" />}>
        <div className="min-w-0 flex-1">
          <p className="text-platform-caption font-semibold text-[var(--cv-fg)]">{message}</p>
          <p className="mt-1 truncate text-platform-caption text-[var(--cv-fg-muted)]">{input.request.url}</p>
          {isDownload && input.request.askWhereToSave ? (
            <label className="mt-2 block text-platform-caption text-[var(--codevalanche-neutral-600)]">
              {studioT("studio.remaining.browserConsentSaveFolder")}
              <Input
                data-testid="codevalanche-browser-consent-save-directory"
                value={saveDirectory}
                onChange={(event) => setSaveDirectory(event.target.value)}
                className="mt-1 h-8 px-2 font-mono text-platform-caption"
              />
            </label>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">{input.isAnswering ? <span role="status">{studioT("studio.core.loading")}</span> : <>
            <Button size="sm" type="button" data-testid="codevalanche-browser-consent-allow-once" onClick={() => input.onDecide("allow_once", directory)}>
              {studioT("studio.remaining.browserConsentAllowOnce")}
            </Button>
            <Button variant="outline" size="sm" type="button" data-testid="codevalanche-browser-consent-allow-always" onClick={() => input.onDecide("allow_always", directory)}>
              {studioT("studio.remaining.browserConsentAllowAlways")}
            </Button>
            <Button variant="outline" size="sm" type="button" data-testid="codevalanche-browser-consent-block" onClick={() => input.onDecide("block_once", null)}>
              {studioT("studio.remaining.browserConsentBlock")}
            </Button>
            <Button variant="outline" size="sm" type="button" data-testid="codevalanche-browser-consent-block-always" onClick={() => input.onDecide("block_always", null)}>
              {studioT("studio.remaining.browserConsentBlockAlways")}
            </Button>
          </>}</div>
        </div>
      </Banner>
    </InlineAlertSurface>
  )
}

/**
 * The History / Downloads drawer under the toolbar: the server-side rows for
 * this project (they survive restarts; the renderer's localStorage does not).
 */
export function CodevalancheStudioBrowserDataPanel(input: {
  mode: "history" | "downloads"
  sharedHistory?: boolean
  history: readonly CodevalancheDesktopBrowserHistoryEntry[]
  downloads: readonly CodevalancheDesktopBrowserDownloadEntry[]
  /** The last read of this list failed; the rows are what was read before. */
  readFailed?: boolean
  onRetry?: () => void
  onOpenUrl: (url: string) => void
  onRemoveHistoryEntry: (entry: CodevalancheDesktopBrowserHistoryEntry) => void
  onClose: () => void
}) {
  const isHistory = input.mode === "history"
  const rows = isHistory ? input.history : input.downloads
  return (
    <div
      data-testid={isHistory ? "codevalanche-browser-history-panel" : "codevalanche-browser-downloads-panel"}
      className="flex max-h-64 shrink-0 flex-col border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]"
    >
      <div className="flex items-center justify-between px-4 py-2">
        <div className="text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
          {isHistory ? studioT("studio.remaining.browserHistory") : studioT("studio.remaining.browserDownloads")}
        </div>
        <Button variant="native" size="unstyled" type="button" onClick={input.onClose} aria-label={studioT("studio.core.close")} className={CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS}>
          <X className="size-[var(--cv-icon)]" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
        {isHistory && input.sharedHistory ? (
          <p className="px-2 pb-2 text-platform-caption text-[var(--cv-fg-secondary)]">
            {studioT("studio.browser.sharedHistory")}
          </p>
        ) : null}
        {input.readFailed && input.onRetry ? (
          <ErrorState presentation="panel" testId="codevalanche-browser-data-read-failed"
            message={settingsT(isHistory ? "settings.browser.historyLoadFailed" : "settings.browser.downloadsLoadFailed")}
            retryLabel={studioT("studio.core.retry")} onRetry={input.onRetry} />
        ) : null}
        {rows.length === 0 ? input.readFailed ? null : (
          <EmptyState message={isHistory ? studioT("studio.remaining.browserHistoryEmpty") : studioT("studio.remaining.browserDownloadsEmpty")} actionLabel={studioT("studio.core.close")} onAction={input.onClose} />
        ) : isHistory ? input.history.map((entry) => (
          <Card variant="inset" padding="sm" key={entry.url} data-testid="codevalanche-browser-history-row" className="flex items-center gap-2">
            <Button variant="native" size="unstyled" type="button" onClick={() => input.onOpenUrl(entry.url)} className="flex min-w-0 flex-1 items-center gap-2 text-start">
              <History className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-platform-caption text-[var(--cv-fg)]">{entry.title || entry.url}</span>
                <span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{entry.url}</span>
              </span>
            </Button>
            <Button variant="native" size="unstyled"
              type="button"
              aria-label={studioT("studio.remaining.browserRemoveHistoryEntry", { url: entry.url })}
              onClick={() => input.onRemoveHistoryEntry(entry)}
              className="grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-destructive"
            >
              <Trash2 className="size-[var(--cv-icon)]" />
            </Button>
          </Card>
        )) : input.downloads.map((entry) => (
          <Card variant="inset" padding="sm" key={entry.id} data-testid="codevalanche-browser-download-row" className="flex items-center gap-2">
            <Download className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-platform-caption text-[var(--cv-fg)]">{entry.filename}</span>
              <span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{entry.savedPath || entry.url}</span>
            </span>
            <StatusPill tone={entry.status === "failed" ? "danger" : entry.status === "saved" ? "success" : "neutral"}>{studioT(`studio.browser.download.status.${entry.status}` as const)}</StatusPill>
          </Card>
        ))}
      </div>
    </div>
  )
}
