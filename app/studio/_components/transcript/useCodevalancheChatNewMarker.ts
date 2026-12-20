"use client"

import { useEffect, useRef, useState } from "react"
import {
  firstUnreadCodevalancheChatTurnId,
  latestCodevalancheChatTurnAt,
  readCodevalancheChatSeenAt,
  writeCodevalancheChatSeenAt,
  type CodevalancheChatSeenTurn,
} from "./codevalancheChatNewMarker"

function seenStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function visible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible"
}

/**
 * The id of the turn the "New" line goes above, or null. Decided when the
 * conversation is shown (and again when the window comes back into view), then
 * kept still while the person reads; everything shown counts as seen.
 */
export function useCodevalancheChatNewMarker(conversationKey: string | null | undefined, turns: readonly CodevalancheChatSeenTurn[]): string | null {
  return useCodevalancheChatNewMarkerState(conversationKey, turns).id
}

/** The same, with the moment the person last looked (the "Away" digest says "since 23:10"). */
export function useCodevalancheChatNewMarkerState(conversationKey: string | null | undefined, turns: readonly CodevalancheChatSeenTurn[]): { id: string | null; seenAt: number | null } {
  const [anchor, setAnchor] = useState<{ key: string; id: string | null; seenAt: number | null } | null>(null)
  const decidedFor = useRef<string | null>(null)
  const latestTurns = useRef(turns)
  latestTurns.current = turns

  useEffect(() => {
    if (!conversationKey || turns.length === 0) return
    const storage = seenStorage()
    if (decidedFor.current !== conversationKey) {
      decidedFor.current = conversationKey
      const seenAt = readCodevalancheChatSeenAt(storage, conversationKey)
      setAnchor({ key: conversationKey, id: firstUnreadCodevalancheChatTurnId(turns, seenAt), seenAt })
    }
    const at = visible() ? latestCodevalancheChatTurnAt(turns) : null
    if (at !== null) writeCodevalancheChatSeenAt(storage, conversationKey, at)
  }, [conversationKey, turns])

  useEffect(() => {
    if (!conversationKey || typeof document === "undefined") return
    const onVisibility = () => {
      if (!visible()) return
      const storage = seenStorage(), current = latestTurns.current
      const seenAt = readCodevalancheChatSeenAt(storage, conversationKey)
      const next = firstUnreadCodevalancheChatTurnId(current, seenAt)
      if (next) setAnchor({ key: conversationKey, id: next, seenAt })
      const at = latestCodevalancheChatTurnAt(current)
      if (at !== null) writeCodevalancheChatSeenAt(storage, conversationKey, at)
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [conversationKey])

  return anchor && anchor.key === conversationKey ? { id: anchor.id, seenAt: anchor.seenAt } : { id: null, seenAt: null }
}
