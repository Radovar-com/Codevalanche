"use client"

import { createContext, useContext, useMemo, useState, type ReactNode } from "react"

type BlockingSlot = { slot: HTMLElement | null; registerSlot: (slot: HTMLElement | null) => void }
const unownedSlot: BlockingSlot = { slot: null, registerSlot: () => undefined }
const BlockingSlotContext = createContext<BlockingSlot>(unownedSlot)

/** React ownership follows portals; DOM order and duplicate chat IDs do not. */
export function AgentChatBlockingSlotProvider({ children }: { children: ReactNode }) {
  const [slot, registerSlot] = useState<HTMLElement | null>(null)
  const value = useMemo(() => ({ slot, registerSlot }), [slot])
  return <BlockingSlotContext.Provider value={value}>{children}</BlockingSlotContext.Provider>
}

export function useAgentChatBlockingSlot(): BlockingSlot {
  return useContext(BlockingSlotContext)
}
