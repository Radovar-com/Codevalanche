/**
 * Where a film or a sound in a chat answer was left, so coming back to the
 * same message finds it at the same second (COR-M2, 5 Dec 2026: "return to
 * the same film, paused and while playing, at the same second").
 *
 * A message unmounts when the person switches conversation or when the long
 * history virtualizes it away; the `<video>`/`<audio>` goes with it. The
 * position is kept here, in memory only (never on disk), keyed by the
 * conversation, the message and the file, and bounded: the least recently
 * touched entry leaves once there are more than
 * `CODEVALANCHE_STUDIO_MEDIA_POSITION_LIMIT`.
 *
 * The state is kept with the second (mandate §5, owner audit 5 Dec 2026): a
 * film left paused comes back paused at that second, a film left playing comes
 * back playing from it. When the webview refuses to start it without a gesture
 * (WebView2's autoplay policy), the player falls back to paused at that second,
 * silently, as Codex and Claude do.
 */
export const CODEVALANCHE_STUDIO_MEDIA_POSITION_LIMIT = 50

export type CodevalancheStudioMediaPosition = { time: number; playing: boolean }

const positions = new Map<string, CodevalancheStudioMediaPosition>()

/** The key of one media file in one message of one conversation, or undefined when the message is unknown. */
export function codevalancheStudioMediaPositionKey(input: {
  conversationId?: string | null
  messageId?: string | null
  url: string
}): string | undefined {
  if (!input.messageId) return undefined
  return JSON.stringify([input.conversationId ?? "", input.messageId, input.url])
}

export function readCodevalancheStudioMediaPosition(key: string | undefined): CodevalancheStudioMediaPosition | undefined {
  if (key === undefined) return undefined
  const position = positions.get(key)
  if (position === undefined) return undefined
  positions.delete(key)
  positions.set(key, position)
  return position
}

export function rememberCodevalancheStudioMediaPosition(key: string | undefined, time: number, playing = false): void {
  if (key === undefined || !Number.isFinite(time) || time < 0) return
  positions.delete(key)
  positions.set(key, { time, playing })
  while (positions.size > CODEVALANCHE_STUDIO_MEDIA_POSITION_LIMIT) {
    const oldest = positions.keys().next().value
    if (oldest === undefined) break
    positions.delete(oldest)
  }
}

/** Tests only: how many positions are held. */
export function countCodevalancheStudioMediaPositions(): number {
  return positions.size
}
