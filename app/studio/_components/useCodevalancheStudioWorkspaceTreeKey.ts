import { useState } from "react"

import { useCodevalancheStudioNewBarEnabled } from "./CodevalancheStudioProjectTabBar"

/**
 * The key of everything the shell shows for a project. With the new top bar a
 * project change keeps the tree; with the previous bar it starts a new one.
 * Switching the bar itself is neither: Settings is open while it happens, and a
 * new tree threw the person from Appearance back to General.
 */
export function useCodevalancheStudioWorkspaceTree(workspaceKey: string): { newBarEnabled: boolean; workspaceTreeKey: string } {
  const newBarEnabled = useCodevalancheStudioNewBarEnabled()
  return { newBarEnabled, workspaceTreeKey: useCodevalancheStudioWorkspaceTreeKey(workspaceKey, newBarEnabled) }
}

export function useCodevalancheStudioWorkspaceTreeKey(workspaceKey: string, newBarEnabled: boolean): string {
  const [tree, setTree] = useState({ workspaceKey, key: workspaceKey })
  if (tree.workspaceKey === workspaceKey) return tree.key
  const next = { workspaceKey, key: newBarEnabled ? tree.key : workspaceKey }
  setTree(next)
  return next.key
}
