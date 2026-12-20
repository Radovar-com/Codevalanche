"use client"

import { useMemo, useSyncExternalStore } from "react"
import { codevalancheStudioArchivedProjectsSnapshot, readCodevalancheStudioArchivedProjects, subscribeCodevalancheStudioArchivedProjects } from "./codevalancheStudioArchivedProjects.ts"

const serverSnapshot = () => "{}"

/** The archived projects (workspace id → when), following every change at once. */
export function useCodevalancheStudioArchivedProjects(): Readonly<Record<string, number>> {
  const snapshot = useSyncExternalStore(subscribeCodevalancheStudioArchivedProjects, codevalancheStudioArchivedProjectsSnapshot, serverSnapshot)
  return useMemo(() => readCodevalancheStudioArchivedProjects({ getItem: () => snapshot, setItem: () => {} }), [snapshot])
}
