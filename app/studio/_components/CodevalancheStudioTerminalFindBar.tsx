"use client"

import { ChevronDown, ChevronUp, X } from "@/components/ui/icons"
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { Terminal } from "@xterm/xterm"

import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"

import {
  findCodevalancheStudioTerminalMatches,
  stepCodevalancheStudioTerminalMatch,
  type CodevalancheStudioTerminalFindMatch,
  type CodevalancheStudioTerminalFindRow,
} from "./codevalancheStudioTerminalFind"

function readTerminalRows(terminal: Terminal): CodevalancheStudioTerminalFindRow[] {
  const buffer = terminal.buffer.active
  const rows: CodevalancheStudioTerminalFindRow[] = []
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index)
    if (!line) break
    // A row that continues below keeps its full width, so the columns after it line up.
    rows.push({ text: line.translateToString(!buffer.getLine(index + 1)?.isWrapped), wrapped: line.isWrapped })
  }
  return rows
}

/**
 * The terminal's find row (Ctrl+F): type, and the most recent match is
 * selected and scrolled into view. Enter goes up to older output, Shift+Enter
 * down, Escape closes and gives the keyboard back to the shell.
 */
export function CodevalancheStudioTerminalFindBar(input: {
  terminal: Terminal
  /** Bumped on every Ctrl+F, so a second press re-selects the query. */
  focusRequest: number
  initialQuery?: string
  onQueryChange?: (query: string) => void
  onClose: () => void
}) {
  const { terminal, focusRequest, onClose } = input
  const { t: studioT } = useCodevalancheStudioLocalization()
  const fieldRef = useRef<HTMLDivElement | null>(null)
  const [query, setQuery] = useState(input.initialQuery ?? "")
  const [found, setFound] = useState<{ matches: CodevalancheStudioTerminalFindMatch[]; index: number | null }>(() => {
    // Count against the current output without selecting text (copy-on-select) or moving the viewport.
    const matches = query ? findCodevalancheStudioTerminalMatches(readTerminalRows(terminal), query) : []
    return { matches, index: stepCodevalancheStudioTerminalMatch(matches.length, null, -1) }
  })

  useEffect(() => {
    const field = fieldRef.current?.querySelector("input")
    field?.focus()
    field?.select()
  }, [focusRequest])

  const show = (matches: CodevalancheStudioTerminalFindMatch[], index: number | null) => {
    setFound({ matches, index })
    const match = index === null ? null : matches[index]
    if (!match) {
      terminal.clearSelection()
      return
    }
    terminal.select(match.col, match.row, match.length)
    terminal.scrollToLine(Math.max(0, match.row - Math.floor(terminal.rows / 2)))
  }

  const search = (next: string) => {
    setQuery(next)
    input.onQueryChange?.(next)
    const matches = findCodevalancheStudioTerminalMatches(readTerminalRows(terminal), next)
    show(matches, stepCodevalancheStudioTerminalMatch(matches.length, null, -1))
  }

  // The output keeps coming while the row is open: each step reads it again.
  const step = (direction: 1 | -1) => {
    const matches = findCodevalancheStudioTerminalMatches(readTerminalRows(terminal), query)
    const current = found.index !== null && found.index < matches.length ? found.index : null
    show(matches, stepCodevalancheStudioTerminalMatch(matches.length, current, direction))
    if (!matches.length) fieldRef.current?.querySelector("input")?.focus({ preventScroll: true })
  }

  const close = () => {
    terminal.clearSelection()
    onClose()
    terminal.focus()
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault()
      step(event.shiftKey ? 1 : -1)
    }
  }

  const count = query
    ? found.matches.length === 0
      ? studioT("studio.terminal.find.none")
      : studioT("studio.terminal.find.count", { current: (found.index ?? 0) + 1, total: found.matches.length })
    : ""

  return (
    <div
      role="search"
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return
        event.preventDefault()
        close()
      }}
      className="absolute end-2 top-2 z-[var(--cv-layer-sticky)] flex max-w-[calc(100%-1rem)] items-center gap-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-1 shadow-[var(--cv-elevation-raised)]"
      data-testid="codevalanche-studio-pty-find"
    >
      <div ref={fieldRef} className="w-48 min-w-0 shrink">
        <SearchField
          size="sm"
          value={query}
          onValueChange={search}
          onKeyDown={onKeyDown}
          aria-label={studioT("studio.terminal.find.label")}
          placeholder={studioT("studio.terminal.find.label")}
          data-testid="codevalanche-studio-pty-find-input"
        />
      </div>
      <span role="status" aria-live="polite" className="shrink-0 whitespace-nowrap px-1 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-studio-pty-find-count">
        {count}
      </span>
      {found.matches.length > 0 ? (
        <>
          <Button variant="ghost" size="icon-sm" aria-label={studioT("studio.terminal.find.previous")} title={studioT("studio.terminal.find.previous")} onClick={() => step(-1)} data-testid="codevalanche-studio-pty-find-previous">
            <ChevronUp aria-hidden className="size-[var(--cv-icon)]" />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={studioT("studio.terminal.find.next")} title={studioT("studio.terminal.find.next")} onClick={() => step(1)} data-testid="codevalanche-studio-pty-find-next">
            <ChevronDown aria-hidden className="size-[var(--cv-icon)]" />
          </Button>
        </>
      ) : null}
      <Button variant="ghost" size="icon-sm" aria-label={studioT("studio.terminal.find.close")} title={studioT("studio.terminal.find.close")} onClick={close} data-testid="codevalanche-studio-pty-find-close">
        <X aria-hidden className="size-[var(--cv-icon)]" />
      </Button>
    </div>
  )
}
