import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import type { NewProjectChoice } from "./codevalancheStudioNewProject.ts"

/**
 * Every "New project" door (owner, 9 Nov 2026) opens the one New project window
 * the sidebar holds; before the sidebar is there to hold it, the door falls back
 * to the folder picker. The new project takes the screen, so the door asks about unfinished work before anyone fills it in.
 */
let opener: ((choice?: NewProjectChoice) => void) | null = null

export function holdCodevalancheStudioNewProjectWindow(open: (choice?: NewProjectChoice) => void): () => void {
  opener = open
  return () => { if (opener === open) opener = null }
}

export function openCodevalancheStudioNewProject(folderPicker: () => void, choice?: NewProjectChoice): void {
  if (!mayLeaveStudioConversation()) return
  if (opener) opener(choice)
  else folderPicker()
}
