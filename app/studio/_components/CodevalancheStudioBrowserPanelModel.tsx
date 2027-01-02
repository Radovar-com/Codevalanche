"use client"

import { Button } from "@/components/ui/button"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { EllipsisVertical as MoreVertical, RefreshCw, Link2, ExternalLink, Plus, History, Download, Eye, ScreenShare } from "@/components/ui/icons"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  createDefaultCodevalanchePreviewViewportSelection,
  parseCodevalanchePreviewViewportSelection,
  serializeCodevalanchePreviewViewportSelection,
  type CodevalanchePreviewDisplayMode,
  type CodevalanchePreviewViewportSelection,
} from "@/lib/codevalanche/workspace/workspacePreviewViewport.ts"

const CODEVALANCHE_STUDIO_PREVIEW_VIEWPORT_STORAGE_PREFIX = "codevalanche-studio-preview-viewport:"

export type CodevalancheStudioPreviewViewportState = {
  displayMode: CodevalanchePreviewDisplayMode
  selection: CodevalanchePreviewViewportSelection
}

export function createDefaultCodevalancheStudioPreviewViewportState(): CodevalancheStudioPreviewViewportState {
  return { displayMode: "fit", selection: createDefaultCodevalanchePreviewViewportSelection() }
}

/**
 * The chosen viewport is per project and lives in session storage, so switching
 * side-panel tabs or reopening the Browser keeps it while a different project
 * starts from the default.
 */
export function readStoredCodevalancheStudioPreviewViewport(
  workspaceId: string,
): CodevalancheStudioPreviewViewportState {
  if (typeof window === "undefined" || !workspaceId) {
    return createDefaultCodevalancheStudioPreviewViewportState()
  }
  try {
    const stored = window.sessionStorage.getItem(
      `${CODEVALANCHE_STUDIO_PREVIEW_VIEWPORT_STORAGE_PREFIX}${workspaceId}`,
    )
    return parseCodevalanchePreviewViewportSelection(stored) ?? createDefaultCodevalancheStudioPreviewViewportState()
  } catch {
    return createDefaultCodevalancheStudioPreviewViewportState()
  }
}

export function writeStoredCodevalancheStudioPreviewViewport(
  workspaceId: string,
  value: CodevalancheStudioPreviewViewportState,
) {
  if (typeof window === "undefined" || !workspaceId) return
  try {
    window.sessionStorage.setItem(
      `${CODEVALANCHE_STUDIO_PREVIEW_VIEWPORT_STORAGE_PREFIX}${workspaceId}`,
      serializeCodevalanchePreviewViewportSelection(value),
    )
  } catch {
    // A blocked session storage must never break the preview toolbar.
  }
}

export function readCodevalancheStudioPreviewHistoryLength(frame: HTMLIFrameElement | null): number {
  try {
    return frame?.contentWindow?.history.length ?? 0
  } catch {
    // An opaque, credentialless preview may not expose its browser history.
    return 0
  }
}

export type CodevalancheStudioPreviewHistory = { readonly length: number; readonly index: number }

export function reconcileCodevalancheStudioPreviewHistory(
  current: CodevalancheStudioPreviewHistory,
  length: number,
  newFrame: boolean,
): CodevalancheStudioPreviewHistory {
  if (newFrame || length !== current.length) return { length, index: length - 1 }
  return current
}

export function moveCodevalancheStudioPreviewHistory(
  current: CodevalancheStudioPreviewHistory,
  delta: -1 | 1,
): CodevalancheStudioPreviewHistory {
  const index = current.index + delta
  return index >= 0 && index < current.length ? { ...current, index } : current
}

export function CodevalancheStudioBrowserMoreMenu(input: {
  /** False when no tab with a committed URL is active; link actions disable. */
  canActOnActiveUrl: boolean
  onForceReload: () => void
  onCopyLink: () => void
  onOpenExternally: () => void
  onNewTab: () => void
  /** Settings > Browser "Show full URL"; undefined hides the toggle (settings not loaded yet). */
  showFullUrl?: boolean
  onToggleFullUrl?: () => void
  onShowHistory?: () => void
  onShowDownloads?: () => void
  /** Undefined where this window cannot record one. */
  onRecordApp?: () => void
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="native" size="unstyled"
          type="button"
          aria-label={studioT("studio.remaining.browserOptions")}
          title={studioT("studio.remaining.browserOptions")}
          className="grid h-8 w-8 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-secondary)] transition-colors ui-hover-surface"
        >
          <MoreVertical className="size-[var(--cv-icon)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="w-64">
        <DropdownMenuItem disabled={!input.canActOnActiveUrl} onSelect={input.onForceReload}>
          <RefreshCw className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.forceReload")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!input.canActOnActiveUrl} onSelect={input.onCopyLink}>
          <Link2 className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.copyLink")}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!input.canActOnActiveUrl} onSelect={input.onOpenExternally}>
          <ExternalLink className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.openExternally")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={input.onNewTab}><Plus className="size-[var(--cv-icon)]" />{studioT("studio.remaining.newTab")}</DropdownMenuItem>
        {input.onRecordApp ? (
          <DropdownMenuItem data-testid="codevalanche-browser-menu-record-app" onSelect={input.onRecordApp}>
            <ScreenShare className="size-[var(--cv-icon)]" />
            {studioT("studio.mix.record.record")}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        {input.onShowHistory ? (
          <DropdownMenuItem data-testid="codevalanche-browser-menu-history" onSelect={input.onShowHistory}>
            <History className="size-[var(--cv-icon)]" />
            {studioT("studio.remaining.browserHistory")}
          </DropdownMenuItem>
        ) : null}
        {input.onShowDownloads ? (
          <DropdownMenuItem data-testid="codevalanche-browser-menu-downloads" onSelect={input.onShowDownloads}>
            <Download className="size-[var(--cv-icon)]" />
            {studioT("studio.remaining.browserDownloads")}
          </DropdownMenuItem>
        ) : null}
        {input.onToggleFullUrl && input.showFullUrl !== undefined ? (
          <DropdownMenuItem data-testid="codevalanche-browser-menu-full-url" onSelect={input.onToggleFullUrl}>
            <Eye className="size-[var(--cv-icon)]" />
            {input.showFullUrl ? studioT("studio.remaining.browserFullUrlOff") : studioT("studio.remaining.browserFullUrlOn")}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function normalizeCodevalancheStudioBrowserUrl(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ""
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  return `${isCodevalancheStudioLikelyLocalAddress(trimmed) ? "http" : "https"}://${trimmed}`
}

export function isCodevalancheStudioHttpBrowserUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

export function isCodevalancheStudioLocalBrowserUrl(value: string, options: { allowHttps?: boolean } = {}): boolean {
  try {
    const url = new URL(value)
    const hostname = url.hostname.toLowerCase()
    return (
      (url.protocol === "http:" || (options.allowHttps === true && url.protocol === "https:")) &&
      (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]")
    )
  } catch {
    return false
  }
}

export function isCodevalancheStudioLikelyLocalAddress(value: string): boolean {
  return /^(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(value)
}

export async function readCodevalancheStudioBrowserJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}
