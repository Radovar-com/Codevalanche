"use client"
import { DialogSurface } from "@/components/ui/dialog"
import { EmptyState } from "@/components/ui/screen-states"

import { useEffect, useState, type ReactNode, type RefObject } from "react"
import { Warning, ExternalLink, X } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Banner } from "@/components/ui/banner"
import { StatusPill } from "@/components/ui/status"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { isCodevalanchePreviewInspectorFrameMessage, isCodevalancheOwnFrameMessageEvent } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import {
  formatCodevalanchePreviewProblemKind,
  formatCodevalanchePreviewProblemSource,
  type CodevalanchePreviewProblem,
  type CodevalanchePreviewProblemHistorySummary,
  type CodevalanchePreviewProblemsBadge,
} from "@/lib/codevalanche/workspace/workspacePreviewProblems.ts"

/**
 * What the Browser panel draws OVER its page rather than above it (owner
 * report 16, 2026-10-07): the problems list opened inline at the top of the
 * panel and pushed the page down. It is now a drawer on the panel's end side,
 * over the page, closed by its X or Escape.
 *
 * The preview tab is a frame in the renderer, so the drawer simply covers it
 * and the page does not move. A native tab is a child WINDOW that nothing in
 * the renderer can cover (D68): while the drawer is open, that page yields the
 * drawer's strip at its end edge - the same width, from the same expression -
 * instead of being pushed down or blanked.
 */
export const CODEVALANCHE_BROWSER_DRAWER_WIDTH = "min(26rem, 100%)"

/** The panel's icon action (back, forward, close...): one class, shared with the toolbar. */
export const CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS = "grid h-8 w-8 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-secondary)] transition-colors ui-hover-surface disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--cv-fg-secondary)]"

export function CodevalancheStudioBrowserDrawer(input: { children: ReactNode; onClose?: () => void }) {
  return (
    <DialogSurface modal={false} onClose={() => input.onClose?.()} aria-labelledby="codevalanche-preview-problems-heading">
    <div
      data-testid="codevalanche-browser-drawer"
      className="cv-surface-enter cv-drawer-end absolute inset-y-0 end-0 z-20 flex min-h-0 flex-col overflow-hidden border-s border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] shadow-xl"
      style={{ width: CODEVALANCHE_BROWSER_DRAWER_WIDTH }}
    >
      {input.children}
    </div>
    </DialogSurface>
  )
}

/** A native page's end inset while renderer surfaces sit over that edge: the drawer's strip, the open menu's, or both. */
export function resolveCodevalancheBrowserNativeInsetEnd(input: { drawerOpen: boolean; menuInsetEnd: number }): string | undefined {
  const insets = [
    input.drawerOpen ? CODEVALANCHE_BROWSER_DRAWER_WIDTH : null,
    input.menuInsetEnd > 0 ? `${Math.ceil(input.menuInsetEnd)}px` : null,
  ].filter((inset): inset is string => inset !== null)
  if (insets.length === 0) return undefined
  return insets.length === 1 ? insets[0] : `max(${insets.join(", ")})`
}

/** Dev servers colour their log lines; the escape sequences are noise in a panel (same pattern as the run steps'). */
const PREVIEW_PROBLEM_ANSI_PATTERN = new RegExp(String.raw`\x1b\[[0-?]*[ -/]*[@-~]`, "gu")
function stripCodevalanchePreviewProblemAnsi(text: string): string {
  return text.replace(PREVIEW_PROBLEM_ANSI_PATTERN, "")
}

export function CodevalancheStudioBrowserProblemsPanel(input: {
  activeProblems: readonly CodevalanchePreviewProblem[]
  badge: CodevalanchePreviewProblemsBadge
  history: CodevalanchePreviewProblemHistorySummary
  askDraft: string | null
  isSendingAsk: boolean
  onAskAgentToFix: () => void
  onSendAsk: () => void
  onCancelAsk: () => void
  onClose: () => void
}) {
  return (
    <section
      data-testid="codevalanche-preview-problems-panel"
      aria-labelledby="codevalanche-preview-problems-heading"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return
        event.stopPropagation()
        input.onClose()
      }}
      className="flex h-full min-h-0 flex-col bg-[var(--cv-surface)]"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--cv-border-subtle)] px-4 py-2">
        <h2
          id="codevalanche-preview-problems-heading"
          className="text-platform-label font-semibold text-[var(--codevalanche-neutral-900)]"
        >
          {studioT("studio.remaining.previewProblems")}
        </h2>
        <span className="text-platform-caption text-[var(--cv-fg-muted)]">
          {input.badge.count === 0
            ? studioT("studio.remaining.noneActive")
            : studioT("studio.browser.activeCount", { count: input.badge.count })}
        </span>
        {/* Owner decision 2026-08-10: no preview-lifecycle control anywhere in
            the browser, the problems context included. Repairing a broken
            preview is the agent's job ("Ask agent to fix"). */}
        <div className="ml-auto flex items-center gap-2">
          <Button variant="native" size="unstyled"
            type="button"
            onClick={input.onClose}
            data-browser-drawer-autofocus=""
            aria-label={studioT("studio.remaining.closeProblems")}
            title={studioT("studio.remaining.closeProblems")}
            className={CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS}
          >
            <X className="size-[var(--cv-icon)]" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {input.activeProblems.length === 0 ? (
<EmptyState testId="codevalanche-preview-problems-history" message={input.badge.total === 0
              ? studioT("studio.remaining.thisPreviewHasNotReportedAProblem")
              : input.history.stale > 0
                ? studioT("studio.remaining.aNewerPreviewLaunchReplacedTheseBeforeItProvedHealthyTheyAre")
                : input.history.recoveredInPlace
                  ? studioT("studio.remaining.noActivePreviewProblems")
                : studioT("studio.remaining.aHealthyNewerPreviewLaunchClearedThemTheyAreKeptAsHistory")} actionLabel={studioT("studio.remaining.closeProblems")} onAction={input.onClose} />
        ) : (
          <ul className="space-y-2">
            {input.activeProblems.map((problem) => (
              <Card asChild variant="inset" padding="sm" key={problem.id}><li
                data-testid="codevalanche-preview-problem"
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <StatusPill tone={problem.severity === "error" ? "danger" : "warning"}>
                    {formatCodevalanchePreviewProblemKind(problem.kind)}
                  </StatusPill>
                  <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                    {formatCodevalanchePreviewProblemSource(problem)}
                  </span>
                  <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                    {problem.detectedAt}
                  </span>
                  {problem.occurrences > 1 ? (
                    <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                      {studioT("studio.remaining.seen")} {problem.occurrences}x
                    </span>
                  ) : null}
                </div>
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-platform-caption text-[var(--cv-fg)]">
                  {stripCodevalanchePreviewProblemAnsi(problem.evidence)}
                </pre>
              </li></Card>
            ))}
          </ul>
        )}

        {input.activeProblems.length > 0 && !input.askDraft ? (
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="codevalanche-preview-problems-ask"
            onClick={input.onAskAgentToFix}
            className="mt-3 inline-flex h-8 items-center rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-platform-caption font-semibold text-[var(--codevalanche-neutral-50)] transition-colors hover:bg-[var(--codevalanche-neutral-800)]"
          >
            {studioT("studio.remaining.askAgentToFix")}
          </Button>
        ) : null}

        {input.askDraft ? (
          // What the turn will carry, before it is sent. The review block is the
          // same string the chat receives, not a summary of it.
          <Card variant="inset" padding="sm" className="mt-3">
            <p className="text-platform-caption font-semibold text-[var(--cv-fg)]">
              {studioT("studio.remaining.thisExactMessageWillBeSentToTheConversation")}
            </p>
            <pre
              data-testid="codevalanche-preview-problem-payload"
              className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words font-mono text-platform-caption text-[var(--cv-fg-secondary)]"
            >
              {input.askDraft}
            </pre>
            <div className="mt-2 flex items-center gap-2">
              {!(input.isSendingAsk) ? <Button variant="native" size="unstyled"
                type="button"
                data-testid="codevalanche-preview-problems-send"
                onClick={input.onSendAsk}

                className="inline-flex h-8 items-center rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-3 text-platform-caption font-semibold text-[var(--codevalanche-neutral-50)] transition-colors hover:bg-[var(--codevalanche-neutral-800)] disabled:opacity-50"
              >
                {studioT("studio.remaining.sendToAgent")}
              </Button> : ((input.isSendingAsk) ? <span role="status" data-testid="codevalanche-preview-problems-send">{studioT("studio.core.loading")}</span> : null)}
              <Button variant="native" size="unstyled"
                type="button"
                data-testid="codevalanche-preview-problems-cancel"
                onClick={input.onCancelAsk}
                className="inline-flex h-8 items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-3 text-platform-caption font-medium text-[var(--cv-fg)] transition-colors ui-hover-surface"
              >
                {studioT("studio.core.cancel")}
              </Button>
            </div>
          </Card>
        ) : null}
      </div>
    </section>
  )
}

/**
 * Owner report 15 (2026-10-07): the "Workspace preview" tab stayed blank. Its
 * frame is sandboxed without `allow-same-origin`, so the page has an opaque
 * origin and every `<script type="module">` it loads is a CORS request from
 * `Origin: null`. Vite 6.0.9+ answers CORS only for localhost origins, so the
 * dev server refused the page's own scripts and nothing ever rendered - while
 * a native tab on the same address, a real origin, worked. The overlay in the
 * page says which of its own scripts failed (`script_blocked`); the tab then
 * says so plainly and offers a browser tab instead of staying blank.
 */
export function useCodevalancheStudioPreviewFrameScriptsBlocked(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  documentKey: string,
): { blocked: boolean; dismiss: () => void } {
  // `dismissed`: the person chose to look at the frame anyway; it holds until
  // the document is replaced (a reload says `ready` again).
  const [state, setState] = useState<{ key: string | null; dismissed: boolean }>({ key: null, dismissed: false })
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // CV-026: this frame (source) at its sandboxed origin, nothing else.
      if (!isCodevalancheOwnFrameMessageEvent(event, iframeRef.current?.contentWindow) || !isCodevalanchePreviewInspectorFrameMessage(event.data)) return
      // A document that (re)loads announces itself before its scripts can fail.
      if (event.data.type === "ready") setState({ key: null, dismissed: false })
      else if (event.data.type === "script_blocked") setState((current) => current.dismissed ? current : { key: documentKey, dismissed: false })
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [documentKey, iframeRef])
  return {
    blocked: state.key === documentKey && !state.dismissed,
    dismiss: () => setState((current) => ({ ...current, dismissed: true })),
  }
}

export function CodevalancheStudioBrowserPreviewBlockedNotice(input: { onOpenInPageTab: () => void; onDismiss: () => void }) {
  return (
    <div
      role="status"
      data-testid="codevalanche-preview-blocked-notice"
      className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[var(--cv-bg)] px-6 text-center"
    >
      <Banner tone="warning" role="presentation" icon={<Warning className="size-[var(--cv-icon)]" />}>
      <p className="text-platform-label font-semibold text-[var(--cv-fg)]">
        {studioT("studio.remaining.previewScriptsBlockedTitle")}
      </p>
      <p className="max-w-md text-platform-caption text-[var(--cv-fg-secondary)]">
        {studioT("studio.remaining.previewScriptsBlockedBody")}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" size="sm" data-testid="codevalanche-preview-blocked-open" onClick={input.onOpenInPageTab}>
          <ExternalLink aria-hidden="true" />
          {studioT("studio.remaining.openInBrowserTab")}
        </Button>
        {/* The frame stays underneath: whatever the page did manage to show
            is one click away, never hidden for good. */}
        <Button type="button" size="sm" variant="ghost" data-testid="codevalanche-preview-blocked-dismiss" onClick={input.onDismiss}>
          {studioT("studio.core.dismiss")}
        </Button>
      </div></Banner>
    </div>
  )
}
