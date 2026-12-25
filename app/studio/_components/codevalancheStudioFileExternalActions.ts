"use client"

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { isCodevalancheDesktopWorkspaceEditorListResult } from "../../../lib/desktop/codevalancheDesktopHostContract.ts"

/**
 * "Open in VS Code" / "Reveal in folder" for the Files panel and the project
 * menus.
 *
 * Both actions need an absolute path, and both behave differently depending
 * on the surface: inside Electron they go through the desktop workspace
 * bridge (main-process URL building, sender policing, realpath containment)
 * and report the bridge's real {ok, error}; in a plain browser tab the
 * vscode:// deep link is handed to the OS with the user's consent, and reveal
 * falls back to copying the path instead of silently doing nothing.
 */

export type CodevalancheStudioFileExternalOutcome =
  | { status: "opened" }
  | { status: "copied"; value: string }
  | { status: "failed"; error: string }
  | { status: "unavailable" }

import type { DesktopHostArgs, DesktopHostResult } from "../../../lib/generated/contracts/desktop-host/index.ts"

type OpenEditor = DesktopHostArgs<"open_workspace_in_editor">
type CodevalancheDesktopWorkspaceBridge = {
  listWorkspaceEditors?: () => Promise<DesktopHostResult<"list_workspace_editors">>
  openWorkspaceInEditor?: (path: OpenEditor["path"], editor: OpenEditor["editor"]) => Promise<DesktopHostResult<"open_workspace_in_editor">>
  revealWorkspace?: (path: DesktopHostArgs<"reveal_workspace">["path"]) => Promise<DesktopHostResult<"reveal_workspace">>
}

function readDesktopWorkspaceBridge(): CodevalancheDesktopWorkspaceBridge | null {
  if (typeof window === "undefined") return null
  const bridge = (window as typeof window & { codevalancheDesktop?: CodevalancheDesktopWorkspaceBridge }).codevalancheDesktop
  return bridge ?? null
}

/** Joins a workspace root with a workspace-relative path, Windows included. */
export function joinCodevalancheStudioWorkspacePath(workspaceRoot: string, relativePath: string): string {
  const root = workspaceRoot.replace(/[\\/]+$/, "")
  const relative = relativePath.replace(/^[\\/]+/, "")
  if (!root) return relative
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/"
  return `${root}${separator}${relative}`
}

/** Directory portion of an absolute path (the path itself when it has none). */
export function dirnameCodevalancheStudioPath(absolutePath: string): string {
  const index = Math.max(absolutePath.lastIndexOf("/"), absolutePath.lastIndexOf("\\"))
  return index > 0 ? absolutePath.slice(0, index) : absolutePath
}

/** `vscode://file/...` deep link for the WEB fallback. VS Code expects forward slashes. */
export function buildCodevalancheStudioVsCodeUrl(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, "/")
  const withLeadingSlash = normalized.startsWith("/") ? normalized : `/${normalized}`
  return `vscode://file${withLeadingSlash}`
}

async function copyToClipboard(value: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard) return false
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    return false
  }
}

/** f45: the editors a project or file can open in, with their display names (brand names, never translated). */
export const CODEVALANCHE_STUDIO_EXTERNAL_EDITORS = [
  { id: "vscode", name: "VS Code" },
  { id: "cursor", name: "Cursor" },
  { id: "windsurf", name: "Windsurf" },
] as const
export type CodevalancheStudioExternalEditor = (typeof CODEVALANCHE_STUDIO_EXTERNAL_EDITORS)[number]["id"]

/**
 * f45 ("Open in"): the editors installed on this PC, as the desktop shell
 * sees their link handlers. `null` when nobody can tell (a browser tab, an
 * older shell): then every editor is offered and a missing one says so.
 */
export async function readCodevalancheStudioInstalledEditors(): Promise<readonly CodevalancheStudioExternalEditor[] | null> {
  const bridge = readDesktopWorkspaceBridge()
  if (typeof bridge?.listWorkspaceEditors !== "function") return null
  const result = await bridge.listWorkspaceEditors().catch(() => null)
  return isCodevalancheDesktopWorkspaceEditorListResult(result) && result.ok ? result.editors : null
}

const PREFERRED_EDITOR_STORAGE_KEY = "codevalanche.studio.preferredEditor"

/** The editor the person picked last; it becomes the one "Open" uses. */
export function readCodevalancheStudioPreferredEditor(): CodevalancheStudioExternalEditor | null {
  try {
    const value = typeof window === "undefined" ? null : window.localStorage.getItem(PREFERRED_EDITOR_STORAGE_KEY)
    return CODEVALANCHE_STUDIO_EXTERNAL_EDITORS.find(entry => entry.id === value)?.id ?? null
  } catch { return null }
}

export function rememberCodevalancheStudioPreferredEditor(editor: CodevalancheStudioExternalEditor): void {
  try { if (typeof window !== "undefined") window.localStorage.setItem(PREFERRED_EDITOR_STORAGE_KEY, editor) } catch { /* a per-viewer convenience only */ }
}

export type CodevalancheStudioOfferedEditors = {
  readonly editors: readonly (typeof CODEVALANCHE_STUDIO_EXTERNAL_EDITORS)[number][]
  /** What one click on "Open" uses: the last pick when it is still installed, else the first installed. */
  readonly primary: CodevalancheStudioExternalEditor | null
}

/** Only installed editors are offered; none installed offers nothing (the control hides). */
export function selectCodevalancheStudioOfferedEditors(
  installed: readonly CodevalancheStudioExternalEditor[] | null,
  preferred: CodevalancheStudioExternalEditor | null,
): CodevalancheStudioOfferedEditors {
  const editors = CODEVALANCHE_STUDIO_EXTERNAL_EDITORS.filter(entry => installed === null || installed.includes(entry.id))
  const primary = editors.find(entry => entry.id === preferred)?.id ?? editors[0]?.id ?? null
  return { editors, primary }
}

export async function openCodevalancheStudioPathInEditor(
  absolutePath: string,
  editor: CodevalancheStudioExternalEditor,
): Promise<CodevalancheStudioFileExternalOutcome> {
  const bridge = readDesktopWorkspaceBridge()
  if (typeof bridge?.openWorkspaceInEditor === "function") {
    const result = await bridge.openWorkspaceInEditor(absolutePath, editor).catch(() => null)
    return result?.ok === true
      ? { status: "opened" }
      : { status: "failed", error: result?.error || "workspace_editor_open_failed" }
  }
  if (typeof window !== "undefined") {
    // The browser asks the user before handing an editor:// link to the OS,
    // so this stays a user-visible, user-approved hop.
    window.location.href = buildCodevalancheStudioVsCodeUrl(absolutePath).replace(/^vscode:/, `${editor}:`)
    return { status: "opened" }
  }
  return { status: "unavailable" }
}

export async function openCodevalancheStudioFileInVsCode(
  absolutePath: string,
): Promise<CodevalancheStudioFileExternalOutcome> {
  return openCodevalancheStudioPathInEditor(absolutePath, "vscode")
}

/** f45: what the project menu says after "Open in editor"; `null` means it opened. */
export function describeCodevalancheStudioEditorOpenOutcome(
  outcome: CodevalancheStudioFileExternalOutcome,
  editor: CodevalancheStudioExternalEditor,
): string | null {
  const name = CODEVALANCHE_STUDIO_EXTERNAL_EDITORS.find(entry => entry.id === editor)?.name ?? editor
  if (outcome.status === "opened" || outcome.status === "copied") return null
  if (outcome.status === "failed" && outcome.error === "workspace_editor_not_installed") {
    return studioT("studio.controls.projectMenu.editorNotInstalled", { editor: name })
  }
  return studioT("studio.controls.projectMenu.editorOpenFailed", { editor: name })
}

/**
 * Reveals one absolute path (file or directory) in the OS file manager. On the
 * desktop this is shell.showItemInFolder via the policed bridge, which
 * highlights the item inside its parent folder.
 */
export async function revealCodevalancheStudioPath(
  absolutePath: string,
  webFallbackCopyValue: string,
): Promise<CodevalancheStudioFileExternalOutcome> {
  const bridge = readDesktopWorkspaceBridge()
  if (typeof bridge?.revealWorkspace === "function") {
    const result = await bridge.revealWorkspace(absolutePath).catch(() => null)
    return result?.ok === true
      ? { status: "opened" }
      : { status: "failed", error: result?.error || "workspace_reveal_failed" }
  }
  return (await copyToClipboard(webFallbackCopyValue))
    ? { status: "copied", value: webFallbackCopyValue }
    : { status: "unavailable" }
}

export async function revealCodevalancheStudioFileFolder(
  absolutePath: string,
): Promise<CodevalancheStudioFileExternalOutcome> {
  // The FILE path crosses the bridge so the file itself is highlighted in its
  // parent; the web fallback copies the containing folder, which is the value
  // a user can actually paste into their file manager.
  return revealCodevalancheStudioPath(absolutePath, dirnameCodevalancheStudioPath(absolutePath))
}

/** Reveals a project's root folder itself in the OS file manager. */
export async function revealCodevalancheStudioWorkspaceRoot(
  workspaceRootDir: string,
): Promise<CodevalancheStudioFileExternalOutcome> {
  return revealCodevalancheStudioPath(workspaceRootDir, workspaceRootDir)
}

/**
 * One shared message map for the project-level "Open in Explorer" surfaces, so
 * the sidebar menu and both conversation menus stay word-for-word identical.
 * `null` means success — nothing to show.
 */
export function describeCodevalancheStudioWorkspaceRevealOutcome(
  outcome: CodevalancheStudioFileExternalOutcome,
): string | null {
  switch (outcome.status) {
    case "opened":
      return null
    case "copied":
      return studioT("studio.files.openFolder.pathCopied")
    case "failed":
      return studioT("studio.files.openFolder.failed", { error: outcome.error })
    case "unavailable":
      return studioT("studio.files.openFolder.needsApp")
  }
}
