import { useSyncExternalStore } from "react"
import type { CodevalancheFigmaContext } from "../../../lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"

/**
 * The Figma file open in the Browser panel on screen, for the composer beside
 * it (22 Oct 2026). The panel publishes its active Figma tab's committed
 * address; the composer of the same conversation shows it as a context chip
 * and sends it with the next message. The person's × hides it for that
 * message only: it comes back when the selection changes or the message is
 * sent. Nothing here is persisted.
 */

export type CodevalancheStudioFigmaComposerContext = {
  readonly context: CodevalancheFigmaContext
  /** Compares selections; never shown. */
  readonly selectionKey: string
}

type Published = CodevalancheStudioFigmaComposerContext & {
  readonly owner: symbol
  /** The conversation the panel shows; null: the project's panel, for any conversation. */
  readonly conversationId: string | null
}

let published: Published | null = null
let dismissedKey: string | null = null
let version = 0
const listeners = new Set<() => void>()

function emit() {
  version += 1
  for (const listener of listeners) listener()
}

export function publishCodevalancheStudioFigmaContext(owner: symbol, value: Omit<Published, "owner"> | null) {
  if (value === null) {
    if (published?.owner !== owner) return
    published = null
    emit()
    return
  }
  if (published && published.owner === owner && published.selectionKey === value.selectionKey
    && published.conversationId === value.conversationId && published.context.fileName === value.context.fileName) return
  if (published?.selectionKey !== value.selectionKey) dismissedKey = null
  published = { ...value, owner }
  emit()
}

/** The chip's ×: this selection stays out of the next message. */
export function dismissCodevalancheStudioFigmaContext() {
  if (!published || dismissedKey === published.selectionKey) return
  dismissedKey = published.selectionKey
  emit()
}

/** A message went out: the next one carries the context again. */
export function resetCodevalancheStudioFigmaContextDismissal() {
  if (dismissedKey === null) return
  dismissedKey = null
  emit()
}

/** What the composer of `conversationId` shows and sends, or null. */
export function readCodevalancheStudioFigmaComposerContext(conversationId: string | null): CodevalancheStudioFigmaComposerContext | null {
  if (!published) return null
  if (published.conversationId !== null && conversationId !== null && published.conversationId !== conversationId) return null
  if (dismissedKey === published.selectionKey) return null
  return { context: published.context, selectionKey: published.selectionKey }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

let cached: { version: number; conversationId: string | null; value: CodevalancheStudioFigmaComposerContext | null } | null = null

function snapshotFor(conversationId: string | null) {
  if (!cached || cached.version !== version || cached.conversationId !== conversationId) {
    cached = { version, conversationId, value: readCodevalancheStudioFigmaComposerContext(conversationId) }
  }
  return cached.value
}

export function useCodevalancheStudioFigmaComposerContext(conversationId: string | null): CodevalancheStudioFigmaComposerContext | null {
  return useSyncExternalStore(subscribe, () => snapshotFor(conversationId), () => null)
}
