"use client"
import { createContext, useContext, type ReactNode } from "react"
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
/** What is inside stays mounted across projects; the hook starts over by itself (a key here rebuilt the whole window). */
export function CodevalancheStudioArtifactsProvider(input: ArtifactsInput & { children: ReactNode }) {
  const state = useCodevalancheStudioArtifacts(input)
  useCodevalanchePageCheckTheme(input.workspaceId)
  return <Context.Provider value={state}>{input.children}</Context.Provider>
}
