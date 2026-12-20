"use client"
import { createContext, useContext } from "react"

export type CodevalancheProjectsThreadNavigation = {
  workspaceId: string
  conversationId: string
  requestEventRef?: string
}
export const CodevalancheStudioProjectsNavigationContext = createContext<((target: CodevalancheProjectsThreadNavigation) => boolean) | null>(null)
export const useCodevalancheStudioProjectsNavigation = () => useContext(CodevalancheStudioProjectsNavigationContext)
