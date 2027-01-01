"use client"

import { createContext, useContext, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { X } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioMidRunQuietContext } from "./CodevalancheStudioMidRunMessage"
import type { CodevalancheStudioQueuedPrompt } from "./codevalancheStudioChatPanelShared"

/** A message the running turn took and the agent has not read yet. */
export type UnreadSentMessage = { runId: string; messageId: string; body: string }

/** What the open conversation can do with a message the agent has not read. */
export type UnreadMessageControls = {
  /** The run whose agent reads a message at once when asked; null when it cannot. */
  liveRunId: string | null
  sendNow: (message: UnreadSentMessage) => Promise<void>
  takeBack: (message: UnreadSentMessage) => Promise<void>
  /** Hands a waiting row to the running agent and has it read at once. */
  sendRowNow: (row: CodevalancheStudioQueuedPrompt) => Promise<void>
  /** `false`: the box holds other files, so the row is edited in its place. */
  takeRowBack: (row: CodevalancheStudioQueuedPrompt) => Promise<boolean>
}

export const UnreadMessageContext = createContext<UnreadMessageControls | null>(null)

/** "Send now" and the X, as Claude Code shows them on a message it has not read. */
export function UnreadMessageButtons({ sendNow, takeBack }: { sendNow?: () => Promise<unknown>; takeBack: () => Promise<unknown> }) {
  const pending = useRef(false)
  const [phase, setPhase] = useState<"ready" | "asking">("ready")
  const busy = phase === "asking"
  const press = async (act: () => Promise<unknown>) => {
    if (pending.current) return
    pending.current = true
    setPhase("asking")
    try { await act() } finally { pending.current = false; setPhase("ready") }
  }
  return <span className="inline-flex items-center gap-2" aria-busy={busy}>
    {sendNow ? (
      <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-unread-message-send-now" disabled={busy}
        className="underline underline-offset-2 ui-hover-surface ui-hover-ink" onClick={() => void press(sendNow)}>
        {studioT("studio.midRun.sendNow")}
      </Button>
    ) : null}
    <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-unread-message-take-back" disabled={busy}
      aria-label={studioT("studio.midRun.takeBack")} title={studioT("studio.midRun.takeBack")}
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] ui-hover-surface"
      onClick={() => void press(takeBack)}>
      <X className="h-3.5 w-3.5" />
    </Button>
  </span>
}

/** Under a sent message, until the agent reads it. */
export function UnreadSentMessageActions({ message }: { message: UnreadSentMessage }) {
  const controls = useContext(UnreadMessageContext)
  const quiet = useContext(CodevalancheStudioMidRunQuietContext)
  if (quiet || !controls || controls.liveRunId !== message.runId) return null
  return <UnreadMessageButtons sendNow={() => controls.sendNow(message)} takeBack={() => controls.takeBack(message)} />
}
