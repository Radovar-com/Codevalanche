"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import type { AgentChatLiveSettingOutcome, AgentChatLiveSettingReport } from "./agentChatLiveNativePermission"

/** How long the composer says what happened to a pick made while a run works. */
export const AGENT_CHAT_LIVE_SETTING_NOTE_MS = 6_000

type HeldNote = AgentChatLiveSettingOutcome & { readonly conversationKey: string; readonly serial: number }

/**
 * Owner, 14 Oct 2026: the inline note under the composer's run bar ("applied
 * now" / "from your next message"). A note belongs to the conversation the pick
 * was made in: an answer that lands after the view moved to another one is not
 * shown there. The newest pick replaces the note and restarts its time.
 */
export function useAgentChatLiveSettingNote(conversationKey: string): {
  readonly note: AgentChatLiveSettingOutcome | null
  readonly report: AgentChatLiveSettingReport
} {
  const [held, setHeld] = useState<HeldNote | null>(null)
  const serialRef = useRef(0)
  const report = useMemo<AgentChatLiveSettingReport>(() => {
    // Allocate at selection time. Two successive runs may reply in either order.
    function reserve() {
      const serial = ++serialRef.current
      setHeld(null)
      return (outcome: AgentChatLiveSettingOutcome) => {
        if (serialRef.current === serial) setHeld({ ...outcome, conversationKey, serial })
      }
    }
    return Object.assign((outcome: AgentChatLiveSettingOutcome) => reserve()(outcome), { reserve })
  }, [conversationKey])
  const serial = held?.serial ?? null
  useEffect(() => {
    if (serial === null) return
    const timer = setTimeout(() => setHeld((current) => current?.serial === serial ? null : current), AGENT_CHAT_LIVE_SETTING_NOTE_MS)
    return () => clearTimeout(timer)
  }, [serial])
  const note = useMemo(
    () => held && held.conversationKey === conversationKey ? { setting: held.setting, applied: held.applied } : null,
    [held, conversationKey],
  )
  return { note, report }
}
