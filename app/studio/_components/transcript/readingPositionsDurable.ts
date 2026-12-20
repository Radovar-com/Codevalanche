/**
 * Where the reader was in each conversation, kept across a restart (Maintainer, 25 Nov 2026, drum-30 step 4:
 * row 200 before closing, row 378 after reopening).
 *
 * Every boot has a new loopback origin, so a position kept only in this window's memory or in
 * `localStorage` is gone after a restart. The positions are therefore one durable renderer
 * preference (`STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS`): written to `localStorage`, announced, kept
 * by the Studio's mirror and put back into `localStorage` before the next boot reads it.
 *
 * A position names a message id and a few numbers, never the words of the conversation.
 */
import { announceCodevalancheDurableRendererPreference } from "../../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import {
  CODEVALANCHE_TRANSCRIPT_SCROLL_POSITION_MAX_ENTRIES,
  createCodevalancheTranscriptScrollPositionStore,
  rememberCodevalancheTranscriptScrollPosition,
  type CodevalancheTranscriptScrollPosition,
  type CodevalancheTranscriptScrollPositionStore,
} from "./scrollRestore.ts"

export const CODEVALANCHE_TRANSCRIPT_READING_POSITIONS_STORAGE_KEY = "codevalanche-studio:reading-positions:v1"
/** Under the 32 000-character cap of one durable value. */
const READING_POSITIONS_MAX_CHARS = 30_000
const SAVE_DELAY_MS = 800

function finiteOr(value: unknown, fallback: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

/** A value this build cannot read is "no positions"; one bad entry drops only itself. */
export function parseCodevalancheReadingPositions(raw: string | null): Array<[string, CodevalancheTranscriptScrollPosition]> {
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  const kept: Array<[string, CodevalancheTranscriptScrollPosition]> = []
  for (const entry of parsed) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") continue
    const value = entry[1] as Record<string, unknown>
    const scrollTop = finiteOr(value.scrollTop, null)
    const distanceFromBottom = finiteOr(value.distanceFromBottom, null)
    const totalTurns = finiteOr(value.totalTurns, null)
    if (scrollTop === null || distanceFromBottom === null || totalTurns === null) continue
    const anchorOffsetTop = finiteOr(value.anchorOffsetTop, null)
    const anchorThreadIndex = finiteOr(value.anchorThreadIndex, null)
    kept.push([entry[0], {
      scrollTop,
      distanceFromBottom,
      anchorMessageId: typeof value.anchorMessageId === "string" ? value.anchorMessageId : null,
      ...(anchorOffsetTop === null ? {} : { anchorOffsetTop }),
      ...(anchorThreadIndex === null ? {} : { anchorThreadIndex }),
      totalTurns,
      followingEnd: value.followingEnd === true,
    }])
  }
  return kept.slice(-CODEVALANCHE_TRANSCRIPT_SCROLL_POSITION_MAX_ENTRIES)
}

export function serializeCodevalancheReadingPositions(entries: Iterable<[string, CodevalancheTranscriptScrollPosition]>): string {
  const list = [...entries].slice(-CODEVALANCHE_TRANSCRIPT_SCROLL_POSITION_MAX_ENTRIES)
  let text = JSON.stringify(list)
  // The oldest go first when the value would pass the durable cap.
  while (text.length > READING_POSITIONS_MAX_CHARS && list.length > 0) {
    list.shift()
    text = JSON.stringify(list)
  }
  return text
}

function readKept(): string | null {
  try { return window.localStorage.getItem(CODEVALANCHE_TRANSCRIPT_READING_POSITIONS_STORAGE_KEY) } catch { return null }
}

/** A store that starts with the positions kept from earlier boots. */
export function createDurableCodevalancheTranscriptScrollPositionStore(): CodevalancheTranscriptScrollPositionStore {
  const store = createCodevalancheTranscriptScrollPositionStore()
  if (typeof window === "undefined") return store
  for (const [key, position] of parseCodevalancheReadingPositions(readKept())) {
    rememberCodevalancheTranscriptScrollPosition(store, key, position)
  }
  // Positions taken in this boot that the delayed write has not stored yet are newer than
  // anything kept. A Coordinator's agent pane mounts a new transcript (and a new store) on every
  // opening, so a return within the write delay read the place from before the last scroll and
  // sent the reader to the end (Maintainer, 6 Dec 2026, 1.1.80: "it scrolls down by itself").
  for (const [key, position] of pending) {
    rememberCodevalancheTranscriptScrollPosition(store, key, position)
  }
  return store
}

const pending = new Map<string, CodevalancheTranscriptScrollPosition>()
let timer: ReturnType<typeof setTimeout> | null = null
let pageHideHooked = false

/**
 * Writes the positions that changed, merged into what is kept (a second transcript pane keeps its
 * own entries), then announces the value for the next boot.
 */
export function flushCodevalancheReadingPositions(): void {
  if (timer !== null) { clearTimeout(timer); timer = null }
  if (pending.size === 0 || typeof window === "undefined") return
  const merged = new Map(parseCodevalancheReadingPositions(readKept()))
  for (const [key, position] of pending) {
    merged.delete(key)
    merged.set(key, position)
  }
  pending.clear()
  const value = serializeCodevalancheReadingPositions(merged)
  try { window.localStorage.setItem(CODEVALANCHE_TRANSCRIPT_READING_POSITIONS_STORAGE_KEY, value) } catch { /* this boot still has them */ }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_TRANSCRIPT_READING_POSITIONS_STORAGE_KEY, value)
}

/** Keeps one conversation's position for the next boot, a moment after the reader stops scrolling. */
export function keepCodevalancheReadingPosition(conversationKey: string, position: CodevalancheTranscriptScrollPosition): void {
  if (typeof window === "undefined") return
  pending.set(conversationKey, position)
  if (!pageHideHooked) {
    pageHideHooked = true
    try { window.addEventListener("pagehide", flushCodevalancheReadingPositions) } catch { /* the timer still writes */ }
  }
  if (timer !== null) clearTimeout(timer)
  timer = setTimeout(flushCodevalancheReadingPositions, SAVE_DELAY_MS)
}
