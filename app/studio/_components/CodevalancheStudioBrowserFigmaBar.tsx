"use client"

import { ChevronDown, ChevronUp, FilePlus2 } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheFigmaLogo } from "./CodevalancheFigmaLogo"
import type { CodevalancheStudioFigmaRecentFile } from "./codevalancheStudioFigmaModel"

/**
 * The compact Figma bar over an open Figma file (22 Oct 2026): logo, the
 * file's name as a file switcher, and "Compare with the app". The page is a
 * native window that nothing in the renderer can paint over (D68), so the bar
 * is a strip ABOVE the page rather than over Figma's canvas: it never covers
 * Figma's own controls, and it folds down to a thin strip when it is in the way.
 */
export function CodevalancheStudioBrowserFigmaBar(input: {
  fileName: string
  recentFiles: readonly CodevalancheStudioFigmaRecentFile[]
  collapsed: boolean
  onToggleCollapsed: () => void
  onOpenFile: (url: string) => void
  onOpenOtherFile: () => void
  onCompare?: () => void
}) {
  if (input.collapsed) {
    return (
      <div data-testid="codevalanche-browser-figma-bar" data-collapsed="true" className="mx-1 flex h-6 shrink-0 items-center justify-end">
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-browser-figma-bar-show"
          aria-label={studioT("studio.figma.bar.show")}
          title={studioT("studio.figma.bar.show")}
          onClick={input.onToggleCollapsed}
          className="flex h-5 items-center gap-1 rounded-[var(--cv-radius-control)] px-2 text-[var(--cv-fg-muted)] transition-colors ui-hover-surface"
        >
          <CodevalancheFigmaLogo className="size-[var(--cv-icon)]" />
          <ChevronDown aria-hidden className="size-[var(--cv-icon)]" />
        </Button>
      </div>
    )
  }
  return (
    <div
      data-testid="codevalanche-browser-figma-bar"
      data-collapsed="false"
      className="mx-1 mb-1 flex h-[var(--cv-control-md)] shrink-0 items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] py-1 pe-1 ps-2"
    >
      <CodevalancheFigmaLogo className="size-[var(--cv-icon)] shrink-0" />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="codevalanche-browser-figma-file-switcher"
            aria-label={studioT("studio.figma.bar.switchFile")}
            title={studioT("studio.figma.bar.switchFile")}
            className="flex min-w-0 items-center gap-1 rounded-[var(--cv-radius-control)] px-2 py-1 text-platform-label font-semibold text-[var(--cv-fg)] transition-colors ui-hover-surface"
          >
            <span className="truncate">{input.fileName}</span>
            <ChevronDown aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          {input.recentFiles.map((file) => (
            <DropdownMenuItem
              key={file.url}
              data-testid="codevalanche-browser-figma-switcher-file"
              onSelect={() => input.onOpenFile(file.url)}
            >
              <CodevalancheFigmaLogo className="size-[var(--cv-icon)] shrink-0" />
              <span className="truncate">{file.name}</span>
            </DropdownMenuItem>
          ))}
          {input.recentFiles.length > 0 ? <DropdownMenuSeparator /> : null}
          <DropdownMenuItem data-testid="codevalanche-browser-figma-switcher-other" onSelect={input.onOpenOtherFile}>
            <FilePlus2 aria-hidden className="size-[var(--cv-icon)] shrink-0" />
            <span>{studioT("studio.figma.bar.otherFile")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="min-w-0 flex-1" />
      {input.onCompare ? <Button size="sm" type="button" data-testid="codevalanche-browser-figma-compare" onClick={input.onCompare} className="h-[var(--cv-control-sm)] shrink-0">
        {studioT("studio.figma.bar.compare")}
      </Button> : null}
      <Button variant="native" size="unstyled"
        type="button"
        data-testid="codevalanche-browser-figma-bar-hide"
        aria-label={studioT("studio.figma.bar.hide")}
        title={studioT("studio.figma.bar.hide")}
        onClick={input.onToggleCollapsed}
        className="grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] transition-colors ui-hover-surface"
      >
        <ChevronUp aria-hidden className="size-[var(--cv-icon)]" />
      </Button>
    </div>
  )
}
