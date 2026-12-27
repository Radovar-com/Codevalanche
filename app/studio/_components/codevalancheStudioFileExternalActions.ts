"use client"

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { selectionReplies, type SelectionReply, type SelectionSuccess, type SelectionError } from "../../../lib/generated/contracts/desktop-host/selection.ts"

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
  | { status: "refused"; error: SelectionError<"open_workspace_in_editor" | "reveal_workspace"> }
  | { status: "invalid"; error: "workspace_editor_open_failed" | "workspace_reveal_failed" }
  | { status: "unavailable" }

import type { DesktopHostArgs } from "../../../lib/generated/contracts/desktop-host/index.ts"

type OpenEditor = DesktopHostArgs<"open_workspace_in_editor">
type CodevalancheDesktopWorkspaceBridge = {
  listWorkspaceEditors?: () => Promise<SelectionReply<"list_workspace_editors">>
  openWorkspaceInEditor?: (path: OpenEditor["path"], editor: OpenEditor["editor"]) => Promise<SelectionReply<"open_workspace_in_editor">>
  revealWorkspace?: (path: DesktopHostArgs<"reveal_workspace">["path"]) => Promise<SelectionReply<"reveal_workspace">>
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
export type CodevalancheStudioExternalEditor = SelectionSuccess<"list_workspace_editors">["editors"][number]
export const CODEVALANCHE_STUDIO_EXTERNAL_EDITORS = [
  { id: "vscode", name: "VS Code" },
  { id: "cursor", name: "Cursor" },
  { id: "windsurf", name: "Windsurf" },
] as const satisfies readonly { id: CodevalancheStudioExternalEditor; name: string }[]

type EditorDiscovery =
  | { status: "ready"; editors: SelectionSuccess<"list_workspace_editors">["editors"] }
  | { status: "unavailable" }
  | { status: "invalid" }
  | { status: "refused"; error: SelectionError<"list_workspace_editors"> }

export async function readCodevalancheStudioInstalledEditors(): Promise<EditorDiscovery> {
  const bridge = readDesktopWorkspaceBridge()
  if (typeof bridge?.listWorkspaceEditors !== "function") return { status: "unavailable" }
  let raw: unknown
  try { raw = await bridge.listWorkspaceEditors() }
  catch { return { status: "unavailable" } }
  if (!selectionReplies.list_workspace_editors(raw)) return { status: "invalid" }
  return raw.ok ? { status: "ready", editors: raw.editors } : { status: "refused", error: raw.error }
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
  if (bridge) {
    if (typeof bridge.openWorkspaceInEditor !== "function") return { status: "unavailable" }
    let raw: unknown
    try { raw = await bridge.openWorkspaceInEditor(absolutePath, editor) }
    catch { return { status: "unavailable" } }
    if (!selectionReplies.open_workspace_in_editor(raw)) return { status: "invalid", error: "workspace_editor_open_failed" }
    return raw.ok ? { status: "opened" } : { status: "refused", error: raw.error }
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
  if (outcome.status === "refused" && outcome.error === "workspace_editor_not_installed") {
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
  if (bridge) {
    if (typeof bridge.revealWorkspace !== "function") return { status: "unavailable" }
    let raw: unknown
    try { raw = await bridge.revealWorkspace(absolutePath) }
    catch { return { status: "unavailable" } }
    if (!selectionReplies.reveal_workspace(raw)) return { status: "invalid", error: "workspace_reveal_failed" }
    return raw.ok ? { status: "opened" } : { status: "refused", error: raw.error }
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
    case "refused":
    case "invalid":
      return studioT("studio.files.openFolder.failed", { error: outcome.error })
    case "unavailable":
      return studioT("studio.files.openFolder.needsApp")
  }
}
