import { createContext } from "react"

/** What the application menu can do to the tabs; the bar around it owns them. */
export type CodevalancheStudioProjectTabMenu = {
  closeTab: (() => void) | null
  reopenTab: (() => void) | null
  closed: readonly { id: string; name: string }[]
  reopen: (id: string) => void
}

export const CodevalancheStudioProjectTabMenuContext = createContext<CodevalancheStudioProjectTabMenu | null>(null)
