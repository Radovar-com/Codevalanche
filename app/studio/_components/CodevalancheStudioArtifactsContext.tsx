"use client"
import { createContext, useContext, type ReactNode } from "react"
import { useCodevalancheStudioArtifacts, type ArtifactsInput } from "./useCodevalancheStudioArtifacts.ts"
import { useCodevalanchePageCheckTheme } from "./useCodevalanchePageCheckTheme"
const Context = createContext<ReturnType<typeof useCodevalancheStudioArtifacts> | null>(null)
export function useStudioArtifacts() { return useContext(Context) }
/** What is inside stays mounted across projects; the hook starts over by itself (a key here rebuilt the whole window). */
export function CodevalancheStudioArtifactsProvider(input: ArtifactsInput & { children: ReactNode }) {
  const state = useCodevalancheStudioArtifacts(input)
  useCodevalanchePageCheckTheme(input.workspaceId)
  return <Context.Provider value={state}>{input.children}</Context.Provider>
}
