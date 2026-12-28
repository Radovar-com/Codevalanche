"use client"

import { Button } from "@/components/ui/button"
import type { KeyboardEvent } from "react"
import { gameCopy } from "./gameLocale.ts"

const strings = {
  undo: "undo.undo",
} as const

// Bound to each game root, never the document or the surrounding workspace.
export function undoShortcut(e: KeyboardEvent, undo: () => void): boolean {
  // Prefer the actual letter on QWERTZ, and the physical key on non-Latin layouts.
  const isZ = e.key.toLowerCase() === "z" || (e.code === "KeyZ" && !/^[a-z]$/i.test(e.key))
  if (e.defaultPrevented || e.nativeEvent.isComposing || e.ctrlKey === e.metaKey || e.altKey || e.shiftKey ||
      !isZ) return false
  const root = e.currentTarget
  const active = root.ownerDocument.activeElement
  if (!active || !root.contains(active) || !root.contains(e.target as Node) ||
      active.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return false
  e.preventDefault()
  e.stopPropagation()
  if (!e.repeat) undo()
  return true
}

/** "Undo (Z)". The keys are the same on every keyboard, so only the label is translated. */
export const withShortcut = (label: string, keys: string) => label + " (" + keys + ")"

type UndoProps = {
  locale: string
  available: boolean
  onUndo: () => void
  className?: string
  highlight?: boolean
  label?: string
  companion?: string
  spent?: boolean
}

export function Undo({ locale, available, onUndo, className, highlight, label, companion, spent }: UndoProps) {
  const text = label ?? gameCopy(locale, strings).undo
  const title = (companion ? companion + " · " : "") + withShortcut(text, "Ctrl+Z / ⌘Z")
  return <Button variant="native" size="unstyled" type="button" className={className} data-undo="" data-lit={highlight}
    title={title} aria-label={text} aria-keyshortcuts="Control+z Meta+z"
    aria-disabled={!available} onClick={() => { if (available) onUndo() }}>
    {companion !== undefined ? (spent ? "✓ " : "↶ ") + text :
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9 4 3 10l6 6M3 10h11a5 5 0 0 1 0 10h-3"/>
      </svg>}
  </Button>
}
