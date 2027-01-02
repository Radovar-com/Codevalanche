"use client"

import { isUserBrowserEvent } from "@/lib/generated/contracts/user-browser-event/index.ts"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"

import { Button } from "@/components/ui/button"

import { Input } from "@/components/ui/input"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { Warning, ArrowLeft, ArrowRight, Camera, Crop, ExternalLink, Earth as Globe2, MousePointer2, RefreshCw, RotateCw } from "@/components/ui/icons"
import { Spinner } from "@/app/_components/Spinner"
import { BusyIndicator } from "@/components/ui/screen-states"
import { InspectorContainer } from "@/app/studio/_components/containers/InspectorContainer"
import type {
  CodevalancheDesktopUserBrowserBridge,
  CodevalancheUserBrowserNativeTabKeeper,
  CodevalancheUserBrowserNavigationIntent,
  CodevalancheUserBrowserSuggestion,
  CodevalancheUserBrowserTab,
  CodevalancheUserBrowserVisibilityCoordinator,
} from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import {
  closeCodevalancheUserBrowserTabOnDocumentUnload,
  createCodevalancheUserBrowserNativeSurfaceSession,
  observeCodevalancheUserBrowserSurfaceObscured,
  type CodevalancheUserBrowserNativeSurfaceSession,
} from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import type { CodevalanchePreviewProblemsBadge } from "@/lib/codevalanche/workspace/workspacePreviewProblems.ts"
import {
  buildCodevalanchePreviewCaptureSummaryLines,
  computeCodevalanchePreviewViewportScale,
  CODEVALANCHE_PREVIEW_VIEWPORT_PRESETS,
  formatCodevalanchePreviewViewportSelection,
  isCodevalanchePreviewViewportRotatable,
  resolveCodevalanchePreviewViewportSize,
  type CodevalanchePreviewCaptureEvidence,
  type CodevalanchePreviewDisplayMode,
  type CodevalanchePreviewViewportKind,
  type CodevalanchePreviewViewportSelection,
} from "@/lib/codevalanche/workspace/workspacePreviewViewport.ts"
import type { CodevalancheStudioBrowserPanelProps } from "./CodevalancheStudioBrowserPanel"
import { CodevalancheStudioBrowserLocalServersHome } from "./CodevalancheStudioBrowserLocalServersHome"
import { CodevalancheStudioBrowserMoreMenu } from "./CodevalancheStudioBrowserPanelModel"
import { CodevalancheStudioBrowserAddressSuggestions } from "./CodevalancheStudioBrowserAddressSuggestions"
import {
  CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS,
  CodevalancheStudioBrowserDrawer,
  CodevalancheStudioBrowserPreviewBlockedNotice,
  resolveCodevalancheBrowserNativeInsetEnd,
  useCodevalancheStudioPreviewFrameScriptsBlocked,
} from "./CodevalancheStudioBrowserPanelOverlays"
import { useCodevalancheUserBrowserFloatingCover } from "./useCodevalancheUserBrowserFloatingCover"
import type { CodevalancheBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import { giveBackCodevalancheStudioBrowserTab, isCodevalancheBrowserAgentWaiting, takeOverCodevalancheStudioBrowserTab, useCodevalancheStudioBrowserAgentHeldTabs } from "./useCodevalancheStudioBrowserAgentActivity"
import { browserAgentFrameStyle, CodevalancheStudioBrowserAgentStatus } from "./CodevalancheStudioBrowserAgentMark"
import { providerBrandColorClassName } from "@/lib/ui/provider-brand-identity.ts"

// The problems list (overlays module) and the tab strip, consent banner and data panel
// (tab chrome module) are re-exported here so callers keep one import.
export { CodevalancheStudioBrowserProblemsPanel } from "./CodevalancheStudioBrowserPanelOverlays"
export {
  CodevalancheStudioBrowserConsentBanner,
  CodevalancheStudioBrowserDataPanel,
  CodevalancheStudioBrowserTabStrip,
} from "./CodevalancheStudioBrowserTabChrome"

// Local workspace previews are untrusted. An opaque, credentialless frame keeps
// host-scoped Codevalanche cookies out of direct loopback requests on other ports.
const LOCAL_BROWSER_IFRAME_SANDBOX = "allow-scripts allow-forms allow-downloads"

// The semantic tokens the rest of Studio uses, so both themes get the same
// contrast without a hand-inverted ramp and a `dark:` twin for every class
// (the twin double-inverted: 1.3:1 on the URL text in dark, 2026-09-09).
const BROWSER_NAV_BUTTON_CLASS = CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS
/** The faint arrow of a direction with no page: its place would read as a missing button. Nothing to press. */
function BrowserNoWay({ children }: { children: ReactNode }) {
  return <span aria-hidden className="grid size-8 place-items-center text-[var(--cv-fg-muted)] opacity-40">{children}</span>
}
const BROWSER_ACTION_BUTTON_CLASS = BROWSER_NAV_BUTTON_CLASS
// Pressed = the selected surface and the accent glyph, like the other toolbar
// toggles. The brand fill with white ink was a white block in dark mode: the
// dark accent is a light mint, and the white glyph vanished on it (bug 6, 5 Dec 2026).
export const BROWSER_ACTIVE_CONTROL_CLASS = "bg-[var(--cv-surface-selected)] text-[var(--cv-accent)]"
const BROWSER_IDLE_CONTROL_CLASS = "text-[var(--cv-fg-secondary)] ui-hover-surface"

// The browser chrome carries navigation, evidence tools, and tab actions only.
// Owner decision 2026-08-10: no Start/Stop/preview-lifecycle control renders
// here - the workspace preview participates as a tab when it is running, and
// agents/other surfaces own its lifecycle.
export function CodevalancheStudioBrowserToolbar(input: {
  activeBrowserUrl: string
  committedBrowserUrl: string
  canReload: boolean
  canGoBack: boolean
  canGoForward: boolean
  isActiveBrowserUrlLocal: boolean
  displayedBrowserAddress: string
  suggestions: readonly CodevalancheUserBrowserSuggestion[]
  showSuggestions: boolean
  isCapturingScreenshot: boolean
  inspectorMode: CodevalancheStudioBrowserPanelProps["inspectorState"]["mode"]
  /** Null when the running local preview is on screen and can be annotated. */
  annotationBlockedReason: string | null
  problemsBadge: CodevalanchePreviewProblemsBadge
  isProblemsPanelOpen: boolean
  onToggleProblems: () => void
  onBack: () => void
  onForward: () => void
  onReload: (force?: boolean) => void
  onAddressChange: (value: string) => void
  onAddressFocusChange: (focused: boolean) => void
  onNavigateAddress: (event: KeyboardEvent<HTMLInputElement>) => void
  onChooseSuggestion: (suggestion: CodevalancheUserBrowserSuggestion) => void
  onTakeScreenshot: () => void
  annotationCheck?: ReactNode
  onToggleAnnotate: () => void
  onCopyLink: () => void
  onOpenExternally: () => void
  onNewTab: () => void
  showFullUrl?: boolean
  onToggleFullUrl?: () => void
  onShowHistory?: () => void
  onShowDownloads?: () => void
  onRecordApp?: () => void
}) {
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const suggestionsRef = useRef<HTMLDivElement | null>(null)
  const [suggestionsOverflowHeight, setSuggestionsOverflowHeight] = useState(0)
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current
    const suggestions = suggestionsRef.current
    if (!input.showSuggestions || !toolbar || !suggestions) {
      setSuggestionsOverflowHeight(0)
      return
    }
    const measureOverflow = () => {
      const overflow = Math.max(0, Math.ceil(suggestions.getBoundingClientRect().bottom - toolbar.getBoundingClientRect().bottom))
      setSuggestionsOverflowHeight(overflow)
    }
    measureOverflow()
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measureOverflow) : null
    observer?.observe(suggestions)
    observer?.observe(toolbar)
    window.addEventListener("resize", measureOverflow)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", measureOverflow)
    }
  }, [input.showSuggestions, input.suggestions])
  return (
    <>
    <div ref={toolbarRef} data-testid="codevalanche-browser-toolbar" className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-1 gap-y-2 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 py-2">
      {/* Keep each direction under its own pointer target even at the ends of the history. */}
      {input.canGoBack || input.canGoForward ? <div className="grid w-16 shrink-0 grid-cols-2">
        {input.canGoBack ? <Button variant="native" size="unstyled"
          type="button"
          onClick={input.onBack}
          className={BROWSER_NAV_BUTTON_CLASS}
          aria-label={studioT("studio.remaining.back")}
          title={studioT("studio.remaining.back")}
        >
          <ArrowLeft className="size-[var(--cv-icon)] rtl:rotate-180" />
        </Button> : <BrowserNoWay><ArrowLeft className="size-[var(--cv-icon)] rtl:rotate-180" /></BrowserNoWay>}
        {input.canGoForward ? <Button variant="native" size="unstyled"
          type="button"
          onClick={input.onForward}
          className={BROWSER_NAV_BUTTON_CLASS + " col-start-2"}
          aria-label={studioT("studio.remaining.forward")}
          title={studioT("studio.remaining.forward")}
        >
          <ArrowRight className="size-[var(--cv-icon)] rtl:rotate-180" />
        </Button> : <BrowserNoWay><ArrowRight className="size-[var(--cv-icon)] rtl:rotate-180" /></BrowserNoWay>}
      </div> : null}
      {input.canReload ? <Button variant="native" size="unstyled"
        type="button"
        onClick={() => input.onReload(false)}
        data-testid={PLAYLIST_TEST_IDS.browserReload}

        aria-label={studioT("studio.remaining.refreshBrowser")}
        title={studioT("studio.core.refresh")}
        className={BROWSER_ACTION_BUTTON_CLASS}
      >
        <RefreshCw className="size-[var(--cv-icon)]" />
      </Button> : null}
      <div className="relative min-w-40 flex-1">
        <Input
          dir="ltr"
          value={input.displayedBrowserAddress}
          onChange={(event) => input.onAddressChange(event.target.value)}
          onKeyDown={input.onNavigateAddress}
          onFocus={() => input.onAddressFocusChange(true)}
          onBlur={() => input.onAddressFocusChange(false)}
          aria-label={studioT("studio.remaining.browserURL")}
          data-codevalanche-pane-focus="browser-address"
          aria-description={
            input.displayedBrowserAddress
              ? studioT("studio.remaining.currentBrowserUrl", { url: input.displayedBrowserAddress })
              : studioT("studio.remaining.searchOrEnterAURL")
          }
          className={input.committedBrowserUrl ? "pr-8 text-left" : "text-left"}
          // A short placeholder: the full sentence was cut to "Search or enter a"
          // in a side pane; it stays the field's description for screen readers.
          placeholder={studioT("studio.browser.addressPlaceholderShort")}
        />
        {input.committedBrowserUrl ? (
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="codevalanche-browser-open-externally"
            onClick={input.onOpenExternally}
            aria-label={studioT("studio.remaining.openExternally")}
            title={studioT("studio.remaining.openExternally")}
            className="absolute right-1 top-1/2 grid size-[var(--cv-control-sm)] -translate-y-1/2 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-secondary)] transition-colors ui-hover-surface"
          >
            <ExternalLink className="size-[var(--cv-icon)]" />
          </Button>
        ) : null}
        {input.showSuggestions ? (
          <CodevalancheStudioBrowserAddressSuggestions
            onDismiss={() => input.onAddressFocusChange(false)}
            suggestions={input.suggestions}
            suggestionsRef={suggestionsRef}
            onChooseSuggestion={input.onChooseSuggestion}
          />
        ) : null}
      </div>
      {!(!input.activeBrowserUrl || !input.isActiveBrowserUrlLocal || input.isCapturingScreenshot) ? <Button variant="native" size="unstyled"
        type="button"
        onClick={input.onTakeScreenshot}

        aria-label={studioT("studio.remaining.takeScreenshot")}
        title={input.isActiveBrowserUrlLocal ? studioT("studio.remaining.takeScreenshot") : studioT("studio.remaining.screenshotEvidenceIsLocalPreviewOnly")}
        className={BROWSER_ACTION_BUTTON_CLASS}
      >
        <Camera className="size-[var(--cv-icon)]" />
      </Button> : input.isCapturingScreenshot ? (
        <span role="status" className="grid h-8 w-8 place-items-center text-[var(--cv-fg-secondary)]">
          <Spinner size="sm" /><span className="sr-only">{studioT("studio.core.loading")}</span>
        </span>
      ) : null}
      {input.annotationCheck}
      <Button variant="native" size="unstyled"
        type="button"
        data-testid="codevalanche-preview-annotate-toggle"
        onClick={input.onToggleAnnotate}
        /* A blocked Annotate stays CLICKABLE: the click surfaces the reason
           as the browser notice (`handleToggleAnnotate`), where a disabled
           button only carried it in a tooltip nobody hovered — the owner
           reported "Annotate does nothing at all" (2026-09-08). Never
           `disabled`: with no page open the reason is "open the preview
           first", which is exactly what the click should say. */
        aria-disabled={Boolean(input.annotationBlockedReason) && input.inspectorMode !== "annotate" ? true : undefined}
        aria-label={input.inspectorMode === "annotate" ? studioT("studio.remaining.exitAnnotateMode") : studioT("studio.remaining.annotate")}
        aria-pressed={input.inspectorMode === "annotate"}
        title={
          input.inspectorMode === "annotate"
            ? studioT("studio.remaining.exitAnnotateMode")
            : input.annotationBlockedReason || studioT("studio.remaining.annotate")
        }
        className={[
          "grid h-8 w-8 place-items-center rounded-[var(--cv-radius-control)] transition-colors",
          input.inspectorMode === "annotate"
            ? BROWSER_ACTIVE_CONTROL_CLASS
            : BROWSER_IDLE_CONTROL_CLASS,
        ].join(" ")}
      >
        <MousePointer2 className="size-[var(--cv-icon)]" />
      </Button>
      {input.problemsBadge.total > 0 ? (
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-preview-problems-badge"
          onClick={input.onToggleProblems}
          aria-expanded={input.isProblemsPanelOpen}
          aria-label={
            input.problemsBadge.count > 0
              ? studioT("studio.browser.problemsActive", { count: input.problemsBadge.count })
              : studioT("studio.remaining.problemsNoneActive")
          }
          title={
            input.problemsBadge.count > 0
              ? studioT("studio.count.previewProblems", { count: input.problemsBadge.count })
              : studioT("studio.remaining.noActivePreviewProblems")
          }
          className={[
            "inline-flex h-8 shrink-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-semibold transition-colors",
            input.problemsBadge.count === 0
              ? "text-[var(--cv-fg-muted)] ui-hover-surface"
              : input.problemsBadge.severity === "error"
                ? "bg-[var(--cv-danger-subtle)] text-[var(--cv-danger)]"
                : "bg-[var(--cv-warning-subtle)] text-[var(--cv-warning)]",
          ].join(" ")}
        >
          <Warning className="size-[var(--cv-icon)]" />
          <span data-testid="codevalanche-preview-problems-count">{input.problemsBadge.count}</span>
        </Button>
      ) : null}
      <CodevalancheStudioBrowserMoreMenu
        canActOnActiveUrl={Boolean(input.committedBrowserUrl)}
        onForceReload={() => input.onReload(true)}
        onCopyLink={input.onCopyLink}
        onOpenExternally={input.onOpenExternally}
        onNewTab={input.onNewTab}
        showFullUrl={input.showFullUrl}
        onToggleFullUrl={input.onToggleFullUrl}
        onShowHistory={input.onShowHistory}
        onShowDownloads={input.onShowDownloads}
        onRecordApp={input.onRecordApp}
      />
    </div>
    {/* Address suggestions still need real layout space above the native
        child HWND. The More menu floats over the page instead (report 16). */}
    {input.showSuggestions ? (
      <div
        data-testid="codevalanche-browser-address-suggestions-space"
        aria-hidden="true"
        className="shrink-0 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]"
        style={{ height: suggestionsOverflowHeight }}
      />
    ) : null}
    </>
  )
}

export function CodevalancheStudioBrowserViewportToolbar(input: {
  displayMode: CodevalanchePreviewDisplayMode
  isCapturing: boolean
  canCapture: boolean
  captureBlockedReason: string | null
  scale: number
  selection: CodevalanchePreviewViewportSelection
  onSelectKind: (kind: CodevalanchePreviewViewportKind) => void
  onToggleOrientation: () => void
  onSelectDisplayMode: (mode: CodevalanchePreviewDisplayMode) => void
  onCapture: () => void
}) {
  const size = resolveCodevalanchePreviewViewportSize(input.selection)
  const rotatable = isCodevalanchePreviewViewportRotatable(input.selection.kind)
  const nextOrientation = input.selection.orientation === "portrait" ? "landscape" : "portrait"
  const rotateLabel = studioT(nextOrientation === "portrait" ? "studio.componentCopy.rotatePortrait" : "studio.componentCopy.rotateLandscape")
  return (
    <div
      data-testid="codevalanche-preview-viewport-toolbar"
      aria-label={studioT("studio.remaining.viewport")}
      role="group"
      className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2"
    >
      <SegmentedControl
        value={input.selection.kind}
        onValueChange={input.onSelectKind}
        ariaLabel={studioT("studio.remaining.viewport")}
        options={CODEVALANCHE_PREVIEW_VIEWPORT_PRESETS.map((preset) => ({
          value: preset.kind,
          label: studioT(`studio.componentCopy.${preset.kind}`),
          testId: `codevalanche-preview-viewport-${preset.kind}`,
          title: studioT("studio.componentCopy.viewportTitle", { device: studioT(`studio.componentCopy.${preset.kind}`), width: preset.base.width, height: preset.base.height, disclaimer: studioT("studio.componentCopy.viewportDisclaimer") }),
        }))}
      />

      <span
        data-testid="codevalanche-preview-viewport-size"
        className="font-mono text-platform-caption text-[var(--cv-fg-secondary)]"
      >
        {size.width} x {size.height}
      </span>

      {rotatable ? (
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-preview-viewport-rotate"
          onClick={input.onToggleOrientation}
          aria-label={rotateLabel}
          title={rotateLabel}
          className={`inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-medium ${BROWSER_IDLE_CONTROL_CLASS}`}
        >
          <RotateCw className="size-[var(--cv-icon)]" />
          <span data-testid="codevalanche-preview-viewport-orientation">{studioT(input.selection.orientation === "portrait" ? "studio.componentCopy.portrait" : "studio.componentCopy.landscape")}</span>
        </Button>
      ) : null}

      <div className="ms-auto flex items-center gap-1">
        <SegmentedControl
          value={input.displayMode}
          onValueChange={input.onSelectDisplayMode}
          ariaLabel={studioT("studio.remaining.scaleTheViewportToFitThePanel")}
          options={(["fit", "actual"] as const).map((mode) => ({
            value: mode,
            label: mode === "fit" ? "Fit" : "100%",
            testId: `codevalanche-preview-display-${mode}`,
            title: mode === "fit" ? studioT("studio.remaining.scaleTheViewportToFitThePanel") : studioT("studio.remaining.showTheViewportAtItsRealSize"),
          }))}
        />
        <span
          data-testid="codevalanche-preview-display-scale"
          className="min-w-11 text-right font-mono text-platform-caption text-[var(--cv-fg-muted)]"
        >
          {Math.round(input.scale * 100)}%
        </span>
        {!(!input.canCapture || input.isCapturing) ? <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-preview-viewport-capture"
          onClick={input.onCapture}

          aria-label={studioT("studio.remaining.captureViewport")}
          title={input.captureBlockedReason || studioT("studio.remaining.captureThisViewport")}
          className={`inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-medium ${BROWSER_IDLE_CONTROL_CLASS} disabled:opacity-40`}
        >
          {input.isCapturing ? <BusyIndicator decorative size="sm" /> : <Crop className="size-[var(--cv-icon)]" />}
          {studioT("studio.remaining.capture")}
        </Button> : ((input.isCapturing) ? <span role="status" data-testid="codevalanche-preview-viewport-capture">{studioT("studio.core.loading")}</span> : null)}
      </div>
    </div>
  )
}

export function CodevalancheStudioBrowserCaptureReview(input: {
  evidence: CodevalanchePreviewCaptureEvidence
  imageUrl: string
  isSending: boolean
  onSend: () => void
  onCancel: () => void
}) {
  return (
    <section
      data-testid="codevalanche-preview-capture-review"
      aria-labelledby="codevalanche-preview-capture-heading"
      className="max-h-[26rem] shrink-0 overflow-auto border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-3"
    >
      <h2
        id="codevalanche-preview-capture-heading"
        className="text-platform-label font-semibold text-[var(--codevalanche-neutral-900)]"
      >
        {studioT("studio.remaining.capturedViewport")}
      </h2>
      <div className="mt-2 flex flex-wrap gap-3">
        <img
          data-testid="codevalanche-preview-capture-image"
          src={input.imageUrl}
          alt={studioT("studio.browser.previewCapturedAt", { selection: formatCodevalanchePreviewViewportSelection(input.evidence.selection) })}
          className="max-h-56 w-auto max-w-full rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] object-contain"
        />
        <dl
          data-testid="codevalanche-preview-capture-evidence"
          className="min-w-56 flex-1 space-y-1 text-platform-caption text-[var(--cv-fg-secondary)]"
        >
          {buildCodevalanchePreviewCaptureSummaryLines(input.evidence).map((line) => {
            const separator = line.indexOf(":")
            return (
              <div key={line} className="flex gap-2">
                <dt className="shrink-0 text-[var(--cv-fg-muted)]">{line.slice(0, separator + 1)}</dt>
                <dd className="min-w-0 break-words font-mono">{line.slice(separator + 1).trim()}</dd>
              </div>
            )
          })}
        </dl>
      </div>
      <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">
        {studioT("studio.componentCopy.viewportDisclaimer")}
      </p>
      <div className="mt-2 flex items-center gap-2">
        {!(input.isSending) ? <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-preview-capture-send"
          onClick={input.onSend}

          className="inline-flex h-8 items-center rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-platform-caption font-semibold text-[var(--codevalanche-neutral-50)] transition-colors hover:bg-[var(--codevalanche-neutral-800)] disabled:opacity-50"
        >
          {studioT("studio.remaining.sendToAgent")}
        </Button> : ((input.isSending) ? <span role="status" data-testid="codevalanche-preview-capture-send">{studioT("studio.core.loading")}</span> : null)}
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-preview-capture-cancel"
          onClick={input.onCancel}
          className="inline-flex h-8 items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-3 text-platform-caption font-medium text-[var(--cv-fg)] transition-colors ui-hover-surface"
        >
          {studioT("studio.core.cancel")}
        </Button>
      </div>
    </section>
  )
}

/**
 * The preview tab renders through the same iframe machinery the annotation,
 * problems, and responsive-capture verticals are wired to. The frame is
 * literally the selected viewport; the wrapper only scales what is already the
 * right size, so the page inside sees the width and height the toolbar reports.
 */
function CodevalancheStudioBrowserPreviewTabLayer(input: {
  tab: CodevalancheUserBrowserTab
  isActive: boolean
  frameKey: number
  iframeRef: RefObject<HTMLIFrameElement | null>
  viewportSelection: CodevalanchePreviewViewportSelection
  displayMode: CodevalanchePreviewDisplayMode
  onViewportScaleChange: (scale: number) => void
  effectiveBrowserSession: CodevalancheStudioBrowserPanelProps["previewState"]["session"]
  previewStateRefreshKey: number
  inspectorState: CodevalancheStudioBrowserPanelProps["inspectorState"]
  previewDispatch: CodevalancheStudioBrowserPanelProps["previewDispatch"]
  previewInspectorEnabled: boolean
  annotationPreviewKey: string | null
  annotationWorkspaceId: string
  onFrameLoad: () => void
  onOpenInPageTab: (url: string) => void
}) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  // Report 15: a frame whose own modules were refused says so, never blank.
  const scriptsBlocked = useCodevalancheStudioPreviewFrameScriptsBlocked(input.iframeRef, `${input.tab.url}:${input.frameKey}`)
  const [available, setAvailable] = useState({ height: 0, width: 0 })
  const viewportSize = resolveCodevalanchePreviewViewportSize(input.viewportSelection)
  const scale = computeCodevalanchePreviewViewportScale({
    available,
    mode: input.displayMode,
    size: viewportSize,
  })

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      setAvailable({ height: stage.clientHeight, width: stage.clientWidth })
    })
    observer.observe(stage)
    setAvailable({ height: stage.clientHeight, width: stage.clientWidth })
    return () => observer.disconnect()
  }, [input.isActive, input.tab.url])

  const reportViewportScale = input.onViewportScaleChange
  useEffect(() => {
    if (!input.isActive) return
    reportViewportScale(scale)
  }, [input.isActive, reportViewportScale, scale])

  return (
    <div
      ref={stageRef}
      aria-hidden={!input.isActive}
      className={[
        "absolute inset-0 overflow-auto bg-[var(--cv-bg)] p-3",
        input.isActive ? "" : "invisible pointer-events-none",
      ].join(" ")}
    >
      <div
        className="mx-auto"
        style={{
          height: `${Math.round(viewportSize.height * scale)}px`,
          width: `${Math.round(viewportSize.width * scale)}px`,
        }}
      >
        <div
          data-testid="codevalanche-preview-viewport-frame"
          data-viewport-width={viewportSize.width}
          data-viewport-height={viewportSize.height}
          className="origin-top-left bg-[var(--cv-surface)] shadow-sm"
          style={{
            height: `${viewportSize.height}px`,
            transform: `scale(${scale})`,
            width: `${viewportSize.width}px`,
          }}
        >
          <iframe
            data-testid={PLAYLIST_TEST_IDS.previewFrame}
            ref={input.iframeRef}
            key={`${input.tab.url}:${input.frameKey}`}
            title={input.tab.title || studioT("studio.remaining.codevalancheWorkspacePreview")}
            src={input.tab.url}
            onLoad={input.onFrameLoad}
            className="h-full w-full border-0 bg-[var(--cv-surface)]"
            referrerPolicy="no-referrer"
            sandbox={LOCAL_BROWSER_IFRAME_SANDBOX}
            {...{ credentialless: "true" }}
          />
        </div>
      </div>
      <InspectorContainer
        state={input.inspectorState}
        dispatch={input.previewDispatch}
        previewIframeRef={input.iframeRef}
        session={input.effectiveBrowserSession}
        annotationPreviewKey={input.annotationPreviewKey}
        annotationWorkspaceId={input.annotationWorkspaceId}
        /* Kept mounted behind a native tab: switched off and silent there, so
           the tab on screen is the only one answering a selection. */
        surfaceActive={input.isActive}
        frameScale={scale}
        refreshKey={input.frameKey + input.previewStateRefreshKey}
        previewInspectorEnabled={input.previewInspectorEnabled}
      />
      {scriptsBlocked.blocked && input.isActive ? (
        <CodevalancheStudioBrowserPreviewBlockedNotice onOpenInPageTab={() => input.onOpenInPageTab(input.tab.url)} onDismiss={scriptsBlocked.dismiss} />
      ) : null}
    </div>
  )
}

/** A measured DOM placeholder for one native child view; it owns no browser engine or native handle. */
export function useCodevalancheUserBrowserEventSubscription(
  bridge: CodevalancheDesktopUserBrowserBridge | null,
  workspaceId: string,
  onEvent: Parameters<CodevalancheDesktopUserBrowserBridge["onUserBrowserEvent"]>[0],
): void {
  const latestOnEventRef = useRef(onEvent)
  latestOnEventRef.current = onEvent
  useEffect(() => {
    if (!bridge) return
    return bridge.onUserBrowserEvent((event) => { if (isUserBrowserEvent(event)) latestOnEventRef.current(event) })
  }, [bridge, workspaceId])
}

export function CodevalancheStudioBrowserNativeTabLayer(input: {
  bridge: CodevalancheDesktopUserBrowserBridge | null
  workspaceId: string
  tab: CodevalancheUserBrowserTab
  isActive: boolean
  navigationIntent: CodevalancheUserBrowserNavigationIntent | null
  visibilityCoordinator: CodevalancheUserBrowserVisibilityCoordinator
  onNativeRefusal: (tabId: string, error: string) => void
  /** The end strip this page yields while the problems drawer floats over it (report 16). */
  insetEnd?: string
  /** Owner, 12 Oct 2026: the conversation's owner and the keeper of its tabs (absent: closed on unmount, as before). */
  owner?: string
  keeper?: CodevalancheUserBrowserNativeTabKeeper
}) {
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const sessionRef = useRef<CodevalancheUserBrowserNativeSurfaceSession | null>(null)
  const latestInputRef = useRef(input)
  latestInputRef.current = input
  const workspaceId = input.workspaceId
  const tabId = input.tab.id
  const bridgeAvailable = input.bridge !== null
  const navigationIntentRevision = input.navigationIntent?.revision ?? 0
  // D68: a modal (Settings, onboarding, any Radix dialog) covers the renderer
  // but not a native child window, so the surface hides while one is open.
  const [modalObscured, setModalObscured] = useState(false)
  useEffect(() => {
    if (typeof document === "undefined") return
    return observeCodevalancheUserBrowserSurfaceObscured({
      surface: surfaceRef.current,
      document,
      createMutationObserver: (callback) => {
        if (typeof MutationObserver === "undefined") return null
        const observer = new MutationObserver(callback)
        return {
          observe: (target, options) => observer.observe(target as Node, options),
          disconnect: () => observer.disconnect(),
        }
      },
      onChange: setModalObscured,
    })
  }, [tabId])
  const isSurfaceVisible = input.isActive && Boolean(input.tab.url) && !modalObscured
  // Owner, 14 Oct 2026: a tooltip, card or menu that reaches over the page shows
  // on it, through an opening in the page's window. Where that cannot be, the
  // page is frozen in its place meanwhile: its picture is laid here, then the
  // native window steps aside (useCodevalancheUserBrowserFloatingCover).
  const cover = useCodevalancheUserBrowserFloatingCover({
    surfaceRef,
    active: isSurfaceVisible,
    bridge: input.bridge,
    workspaceId,
    tabId,
    owner: input.owner,
  })
  const isNativeVisible = isSurfaceVisible && !cover.yieldNative

  useEffect(() => {
    const bridge = latestInputRef.current.bridge
    const surface = surfaceRef.current
    if (!bridge || !surface) return
    const session = createCodevalancheUserBrowserNativeSurfaceSession({
      bridge,
      workspaceId,
      tabId,
      initialUrl: latestInputRef.current.tab.url || "about:blank",
      initialVisible: latestInputRef.current.isActive && Boolean(latestInputRef.current.tab.url),
      surface,
      getViewportRectangle: () => ({
        x: 0,
        y: 0,
        width: window.innerWidth,
        height: window.innerHeight,
      }),
      getContainingRectangle: () => {
        const rectangle = surface.parentElement?.getBoundingClientRect()
        return rectangle
          ? { x: rectangle.x, y: rectangle.y, width: rectangle.width, height: rectangle.height }
          : null
      },
      createResizeObserver: (callback) => {
        if (typeof ResizeObserver !== "function") {
          return { observe: () => undefined, disconnect: () => undefined }
        }
        const observer = new ResizeObserver(callback)
        return {
          observe: (target) => observer.observe(target as Element),
          disconnect: () => observer.disconnect(),
        }
      },
      addGeometryListener: (callback) => {
        window.addEventListener("resize", callback)
        window.addEventListener("scroll", callback, true)
        return () => {
          window.removeEventListener("resize", callback)
          window.removeEventListener("scroll", callback, true)
        }
      },
      requestAnimationFrame: (callback) => window.requestAnimationFrame(callback),
      cancelAnimationFrame: (frameId) => window.cancelAnimationFrame(frameId),
      visibilityCoordinator: input.visibilityCoordinator,
      onRefusal: (error) => latestInputRef.current.onNativeRefusal(tabId, error),
      ...(latestInputRef.current.owner ? { owner: latestInputRef.current.owner } : {}),
      ...(latestInputRef.current.keeper ? { keeper: latestInputRef.current.keeper } : {}),
    })
    sessionRef.current = session
    // A document that is being replaced never runs this cleanup, so the child
    // webview would outlive the page that positioned it. The unload hook closes
    // it directly; a normal unmount detaches the hook and disposes as before.
    const detachUnloadClose = closeCodevalancheUserBrowserTabOnDocumentUnload({
      bridge,
      tabId,
      target: window,
    })
    return () => {
      detachUnloadClose()
      sessionRef.current = null
      session.dispose()
    }
  }, [workspaceId, tabId, bridgeAvailable])

  useEffect(() => {
    const navigationIntent = latestInputRef.current.navigationIntent
    if (navigationIntent) {
      sessionRef.current?.updateNavigationIntent(navigationIntent)
    }
  }, [tabId, navigationIntentRevision])

  useEffect(() => {
    sessionRef.current?.updateVisibility(isNativeVisible)
  }, [tabId, isNativeVisible])

  return (
    <div
      ref={surfaceRef}
      data-testid="codevalanche-browser-native-surface"
      data-tab-id={tabId}
      aria-hidden={!input.isActive}
      aria-label={input.tab.title || studioT("studio.remaining.codevalancheBrowserTab")}
      data-floating-cover={cover.phase === "idle" ? undefined : cover.phase}
      data-floating-cover-capture-ms={cover.captureMs ?? undefined}
      className={[
        "absolute inset-0 overflow-hidden bg-transparent",
        isSurfaceVisible ? "" : "invisible pointer-events-none",
      ].join(" ")}
      style={input.insetEnd ? { insetInlineEnd: input.insetEnd } : undefined}
    >
      {cover.frame ? (
        // The page as it was when the layer opened; a picture, never a target.
        <img
          data-testid="codevalanche-browser-native-frozen-frame"
          src={cover.frame}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full select-none"
        />
      ) : null}
      {!input.bridge && isNativeVisible ? (
        <div
          data-testid="codevalanche-browser-native-only"
          role="status"
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center"
        >
          <Globe2 aria-hidden="true" className="h-10 w-10 text-[var(--cv-fg-muted)]" />
          <p className="text-platform-caption text-[var(--cv-fg-secondary)]">
            {studioT("studio.remaining.webPagesOpenInsideTheDesktopApp")}
          </p>
        </div>
      ) : null}
    </div>
  )
}

/**
 * The tabbed content area keeps native surfaces and local preview frames
 * mounted through tab switches. A blank tab shows the local-servers home.
 */
export function CodevalancheStudioBrowserContent(input: {
  tabs: readonly CodevalancheUserBrowserTab[]
  activeTabId: string | null
  activities?: readonly CodevalancheBrowserAgentActivity[]
  waitingRunIds?: readonly string[]
  workspaceId: string
  /** The project's folder and the conversation on screen, for a server started from the blank tab. */
  workspaceRoot?: string
  conversationId?: string | null
  userBrowserBridge: CodevalancheDesktopUserBrowserBridge | null
  navigationIntents: ReadonlyMap<string, CodevalancheUserBrowserNavigationIntent>
  visibilityCoordinator: CodevalancheUserBrowserVisibilityCoordinator
  nativeTabs?: { owner: string; keeper: CodevalancheUserBrowserNativeTabKeeper }
  frameKeys: ReadonlyMap<string, number>
  previewSession: CodevalancheStudioBrowserPanelProps["previewState"]["session"]
  iframeRef: RefObject<HTMLIFrameElement | null>
  viewportSelection: CodevalanchePreviewViewportSelection
  displayMode: CodevalanchePreviewDisplayMode
  onViewportScaleChange: (scale: number) => void
  effectiveBrowserSession: CodevalancheStudioBrowserPanelProps["previewState"]["session"]
  previewStateRefreshKey: number
  inspectorState: CodevalancheStudioBrowserPanelProps["inspectorState"]
  previewDispatch: CodevalancheStudioBrowserPanelProps["previewDispatch"]
  previewInspectorEnabled: boolean
  annotationPreviewKey: string | null
  annotationWorkspaceId: string
  onFrameLoad: () => void
  onNativeRefusal: (tabId: string, error: string) => void
  onOpenUrlFromHome: (url: string) => void
  onOpenDetectedUrl?: (url: string) => void
  onOpenPreviewTabFromHome: () => void
  /** Report 15: the preview frame could not run its page; show that address in a page tab. */
  onOpenPreviewInPageTab: (url: string) => void
  /** Drawn over the page, at its end edge (the problems drawer, report 16). */
  onCloseDrawer?: () => void
  drawer?: ReactNode
  menuInsetEnd?: number
  /** The Figma tab's start screen, shown instead of the local-servers home on a Figma tab without a file. */
  figmaStart?: ReactNode
}) {
  const activeTab = input.tabs.find((tab) => tab.id === input.activeTabId) || null
  const homeVisible = !activeTab || !activeTab.url
  const figmaStartVisible = homeVisible && activeTab?.kind === "figma" && Boolean(input.figmaStart)
  const nativeInsetEnd = resolveCodevalancheBrowserNativeInsetEnd({ drawerOpen: Boolean(input.drawer) })
  const activity = input.activities?.find(entry => entry.workspaceId === input.workspaceId && entry.tabId === input.activeTabId)
  const waiting = Boolean(activity && isCodevalancheBrowserAgentWaiting(activity, input.activities ?? [], input.waitingRunIds ?? []))
  // Take over (tab 6, badge 8): the band stays while the person has the tab, even with the agent idle.
  const held = useCodevalancheStudioBrowserAgentHeldTabs().some(entry => entry.workspaceId === input.workspaceId && entry.tabId === input.activeTabId)
  const pageActivity = activity && !homeVisible && (activity.status !== "idle" || waiting || held) ? activity : null

  return (
    <div
      data-native-container="true"
      data-testid={pageActivity ? "codevalanche-browser-agent-frame" : undefined}
      // Inset inside the Browser pane (owner, 14 Oct 2026): the page, native or not, sits off the pane's edges.
      className={["relative mx-1 mb-1 flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--cv-radius-control)] bg-[var(--cv-bg)]", pageActivity ? providerBrandColorClassName(pageActivity.actor.providerId) : ""].join(" ")}
      style={pageActivity ? browserAgentFrameStyle(pageActivity.actor.providerId, waiting) : undefined}
    >
      {/* Native children measure this viewport; the app status remains outside it. */}
      <div className={["relative flex min-h-0 flex-1 flex-col", pageActivity ? "text-[var(--cv-fg)]" : ""].join(" ")}>
      {input.tabs.map((tab) => {
        const isActive = tab.id === input.activeTabId
        const frameKey = input.frameKeys.get(tab.id) ?? 0
        if (tab.kind === "preview") {
          return (
            <CodevalancheStudioBrowserPreviewTabLayer
              key={tab.id}
              tab={tab}
              isActive={isActive}
              frameKey={frameKey}
              iframeRef={input.iframeRef}
              viewportSelection={input.viewportSelection}
              displayMode={input.displayMode}
              onViewportScaleChange={input.onViewportScaleChange}
              effectiveBrowserSession={input.effectiveBrowserSession}
              previewStateRefreshKey={input.previewStateRefreshKey}
              inspectorState={input.inspectorState}
              previewDispatch={input.previewDispatch}
              previewInspectorEnabled={input.previewInspectorEnabled}
              annotationPreviewKey={input.annotationPreviewKey}
              annotationWorkspaceId={input.annotationWorkspaceId}
              onFrameLoad={input.onFrameLoad}
              onOpenInPageTab={input.onOpenPreviewInPageTab}
            />
          )
        }
        return (
          <CodevalancheStudioBrowserNativeTabLayer
            key={`${input.workspaceId}:${tab.id}`}
            bridge={input.userBrowserBridge}
            workspaceId={input.workspaceId}
            tab={tab}
            isActive={isActive}
            navigationIntent={input.navigationIntents.get(tab.id) ?? null}
            visibilityCoordinator={input.visibilityCoordinator}
            onNativeRefusal={input.onNativeRefusal}
            insetEnd={nativeInsetEnd}
            owner={input.nativeTabs?.owner}
            keeper={input.nativeTabs?.keeper}
          />
        )
      })}
      {figmaStartVisible ? input.figmaStart : homeVisible ? (
        <CodevalancheStudioBrowserLocalServersHome
          key={input.workspaceId}
          workspaceId={input.workspaceId}
          workspaceRoot={input.workspaceRoot}
          conversationId={input.conversationId}
          previewSession={input.previewSession}
          onOpenUrl={input.onOpenUrlFromHome}
          onOpenDetectedUrl={input.onOpenDetectedUrl}
          onOpenPreviewTab={input.onOpenPreviewTabFromHome}
        />
      ) : null}
      {input.drawer ? <CodevalancheStudioBrowserDrawer onClose={input.onCloseDrawer}>{input.drawer}</CodevalancheStudioBrowserDrawer> : null}
      </div>
      {pageActivity ? <CodevalancheStudioBrowserAgentStatus activity={pageActivity} waiting={waiting} held={held} onTakeOver={() => takeOverCodevalancheStudioBrowserTab(pageActivity.workspaceId, pageActivity.tabId)} onGiveBack={() => giveBackCodevalancheStudioBrowserTab(pageActivity.tabId)} /> : null}
    </div>
  )
}
