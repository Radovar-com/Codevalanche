/**
 * Where the project's results are on screen: in their own pane, or as the Results destination of the project panel.
 * They are read only while one of the two shows them, and opening one never leaves the panel it was chosen in.
 */
export function codevalancheStudioResultsPlace(input: { openKinds: readonly string[]; maximized: string | null | undefined; threadOpen: boolean; destination: string }): { open: boolean; visible: boolean; inPanel: boolean } {
  const pane = input.openKinds.includes("artifacts")
  const panel = input.openKinds.includes("worker") && !input.threadOpen && input.destination === "results"
  const uncovered = (kind: string) => !input.maximized || input.maximized === kind
  return { open: pane || panel, visible: pane && uncovered("artifacts") || panel && uncovered("worker"), inPanel: panel && uncovered("worker") }
}
