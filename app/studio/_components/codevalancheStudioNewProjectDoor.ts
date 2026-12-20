/**
 * Every "New project" door (owner, 9 Nov 2026) opens the one New project window
 * the sidebar holds; before the sidebar is there to hold it, the door falls back
 * to the folder picker.
 */
let opener: (() => void) | null = null

export function holdCodevalancheStudioNewProjectWindow(open: () => void): () => void {
  opener = open
  return () => { if (opener === open) opener = null }
}

export function openCodevalancheStudioNewProject(folderPicker: () => void): void {
  if (opener) opener()
  else folderPicker()
}
