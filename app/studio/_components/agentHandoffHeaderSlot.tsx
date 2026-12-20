'use client'
import { createContext, useContext, type ReactNode } from 'react'

/**
 * Where the handoff button sits (owner, 8 Nov 2026): in the conversation header, just
 * before Activity, one icon like it. The conversation owns the button (it needs the
 * run, the draft and the models); the header owns the place. The header is rendered
 * inside the conversation, so the button travels down this context.
 */
const AgentHandoffHeaderSlotContext = createContext<ReactNode>(null)

export const AgentHandoffHeaderSlotProvider = AgentHandoffHeaderSlotContext.Provider

export function AgentHandoffHeaderSlot() {
  return <>{useContext(AgentHandoffHeaderSlotContext)}</>
}
