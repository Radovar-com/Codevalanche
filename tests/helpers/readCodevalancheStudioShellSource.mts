import { readFileSync } from "node:fs"
import path from "node:path"

/** Expand the no-project view at its Shell call site for source-level readers. */
export function readCodevalancheStudioShellSource(): string {
  const root = process.cwd()
  const shell = readFileSync(path.join(root, "app/studio/_components/CodevalancheStudioShell.tsx"), "utf8").replace(/\r\n/g, "\n")
  const empty = readFileSync(path.join(root, "app/studio/_components/CodevalancheStudioShellEmptyState.tsx"), "utf8").replace(/\r\n/g, "\n")
  const workspace = readFileSync(path.join(root, "app/studio/_components/CodevalancheStudioShellWorkspaceView.tsx"), "utf8").replace(/\r\n/g, "\n")
  const actions = readFileSync(path.join(root, "app/studio/_components/codevalancheStudioShellActions.ts"), "utf8").replace(/\r\n/g, "\n")
  const sidebarResize = readFileSync(path.join(root, "app/studio/_components/useCodevalancheStudioSidebarResize.ts"), "utf8").replace(/\r\n/g, "\n")
  const shellStart = shell.indexOf("  if (!selectedWorkspace) {", shell.indexOf("  const startHarness"))
  const shellEnd = shell.indexOf("  const openCodeReview", shellStart)
  const emptyStart = empty.indexOf("  if (!selectedWorkspace) {")
  const emptyEnd = empty.indexOf("  return null", emptyStart)
  if ([shellStart, shellEnd, emptyStart, emptyEnd].some((at) => at < 0)) {
    throw new Error("Studio Shell empty-state source seam moved")
  }
  return shell.slice(0, shellStart) + empty.slice(emptyStart, emptyEnd) + shell.slice(shellEnd) + "\n" + workspace + "\n" + actions + "\n" + sidebarResize
}
