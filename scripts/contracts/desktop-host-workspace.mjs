// An ordinary workspace dialog accepts no caller-supplied path. The import
// picker has a different receipt and deliberately stays outside this union.
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop workspace: " + name)
  return condition
}
const compact = input => input.replace(/\s+/gu, " ")
const constant = (source, name) => readRustConstant(source, name).value

export function desktopWorkspaceContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split("#[cfg(test)]")[0]
  const shim = rust("host_bridge")
  const validation = compact(rust("commands/validation"))
  const adapter = rust("commands/workspace_selection")
  const authority = rust("commands/authorities/workspace_selection")
  const paths = constant(adapter, "PATHS"), handlers = constant(authority, "PATHS")
  const signatures = new Map()
  for (const verb of ["create", "pick"]) {
    const path = verb + "WorkspaceFolder"
    const command = verb + "_workspace_folder"
    need(paths.includes(path) && handlers.includes(path) &&
      shim.includes(command + ' => ("' + path + '", HostGroup::WorkspaceSelection)') &&
      bridge.includes(path + ": () => noArgs('" + command + "')"), path)
    signatures.set(command, { request: "null", result: "SelectionReply<" + JSON.stringify(command) + ">" })
  }
  need(bridge.includes("const noArgs = (command) => core.invoke(command, { request: null })") &&
    compact(adapter).includes("if !PATHS.contains(&path) { return Err(Refusal(REQUEST_INVALID)); } empty_request(request, REQUEST_INVALID)") &&
    validation.includes("fn empty_request(value: &Value, refusal: &'static str) -> Checked<()> { if value.is_null() { Ok(()) } else { Err(Refusal(refusal)) }"), "request")
  const guard = need(validation.split("pub fn is_canonical_absolute_path(value: &str) -> bool { ")[1], "path validator")
  const bytes = Number(need(/^if value\.is_empty\(\) \|\| value\.len\(\) > ([\d_]+) \|\| value\.contains\('\\0'\) \|\| value\.trim\(\) != value/u.exec(guard), "path limit")[1].replaceAll("_", ""))
  need(Number.isSafeInteger(bytes) && bytes > 0 && adapter.includes("if !is_canonical_absolute_path(path_value)") &&
    guard.includes("(bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && (bytes[2] == b'\\\\' || bytes[2] == b'/'))") &&
    guard.includes('|| value.starts_with("\\\\\\\\")') && guard.includes("if !(value.starts_with('/') || windows_absolute)") &&
    guard.includes("!value .split(['\\\\', '/']) .any(|segment| segment == \".\" || segment == \"..\")"), "path rules")

  // Independent request, routing and path checks above stay in place.
  // Response shapes and codes come from the compiled selection export.
  need(bridge.includes("pickGithubImportFolder: () => noArgs('pick_github_import_folder')"), "pickGithubImportFolder")
  return { signatures, lines: [
    "const workspaceFolderMaxBytes = " + bytes,
    "export type DesktopWorkspaceFolderCommand = " + [...signatures.keys()].map(key => JSON.stringify(key)).join(" | "),
    ...reader,
  ] }
}

const reader = String.raw`
function isWorkspaceFolderPath(path: unknown): path is string {
  // Rust str::len counts UTF-8 bytes. A path is never repaired or trimmed.
  if (typeof path !== "string" || !path || path.length > workspaceFolderMaxBytes ||
    /[\0\p{Surrogate}]|^\p{White_Space}|\p{White_Space}$/u.test(path) ||
    new TextEncoder().encode(path).length > workspaceFolderMaxBytes) return false
  if (!path.startsWith("/") && !path.startsWith("\\\\") && !/^[a-zA-Z]:[\\/]/u.test(path)) return false
  return !path.split(/[\\/]/u).some(segment => segment === "." || segment === "..")
}

export function readDesktopWorkspaceFolder(command: DesktopWorkspaceFolderCommand, raw: unknown) {
  if (!selectionReplies[command](raw)) return { status: "invalid" } as const
  if (!raw.ok) return { status: "refused", error: raw.error } as const
  if (!raw.canceled && !isWorkspaceFolderPath(raw.path)) return { status: "invalid" } as const
  return { status: "accepted", value: raw } as const
}`.split("\n")

export function desktopWorkspaceActionContract(_read, bridge) {
  for (const binding of [
    "listWorkspaceEditors: () => invokeRaw('list_workspace_editors')",
    "openWorkspaceInEditor: (workspacePath, editor) => invokeRaw('open_workspace_in_editor', { path: workspacePath, editor })",
    "revealWorkspace: (workspacePath) => invokeRaw('reveal_workspace', { path: workspacePath })",
  ]) need(compact(bridge).includes(binding), binding)
  return [
    'type WorkspaceAction = "open_workspace_in_editor" | "reveal_workspace"',
    "",
    "export function readDesktopWorkspaceAction(command: WorkspaceAction, raw: unknown): SelectionReply<WorkspaceAction> | null {",
    "  return selectionReplies[command](raw) ? raw : null",
    "}",
  ]
}
