"use client"
import { createContext, useContext, useMemo, type ReactNode } from "react"
import { workspaceArtifactKey } from "@/lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { useCodevalancheStudioArtifacts, type ArtifactsInput } from "./useCodevalancheStudioArtifacts.ts"
import { useCodevalanchePageCheckTheme } from "./useCodevalanchePageCheckTheme"
import { useCodevalancheStudioTeam } from "./codevalancheStudioTeamContext.tsx"
const Context = createContext<ReturnType<typeof useCodevalancheStudioArtifacts> | null>(null)
export function useStudioArtifacts() { return useContext(Context) }
/** A thread by the name the person knows it: its task's in the project's team, else the conversation's own. */
export function useStudioThreadTitle() {
  const team = useCodevalancheStudioTeam()?.team, conversations = useContext(Context)?.conversations
  return (conversationId: string | null | undefined): string | null => (conversationId
    && (team?.rows.find(row => row.conversationId === conversationId)?.title || conversations?.find(row => row.id === conversationId)?.title)) || null
}
/** A thread's message shown in another conversation: its files are read where that thread works. */
export function CodevalancheStudioArtifactsFrom(input: { conversationId: string; children: ReactNode }) {
  const state = useContext(Context), author = input.conversationId
  const value = useMemo(() => {
    if (!state) return null
    const { open, selected, selectedKey, visible, paneOpen } = state
    const isShown = (path: string) => selected === path && selectedKey === workspaceArtifactKey(path, author)
    return { ...state, activePath: visible && selected && isShown(selected) ? selected : null,
      isOpen: (path: string) => (paneOpen ?? visible) && isShown(path),
      open: (path: string, record?: Parameters<typeof open>[1]) => open(path, record, author) }
  }, [state, author])
  return <Context.Provider value={value}>{input.children}</Context.Provider>
}
/** What is inside stays mounted across projects; the hook starts over by itself (a key here rebuilt the whole window). */
export function CodevalancheStudioArtifactsProvider(input: ArtifactsInput & { children: ReactNode }) {
  const state = useCodevalancheStudioArtifacts(input)
  useCodevalanchePageCheckTheme(input.workspaceId)
  return <Context.Provider value={state}>{input.children}</Context.Provider>
}
