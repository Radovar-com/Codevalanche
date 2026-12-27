import type { SelectionSuccess, SelectionError } from "../generated/contracts/desktop-host/selection.ts"
import type { DesktopWorkspaceFolderCommand } from "../generated/contracts/desktop-host/index.ts"

type CodevalancheDesktopModeSource = "electron" | "local-sidecar" | "web-fallback"
export type CodevalancheDesktopPlatform = "windows" | "macos" | "linux"

export type CodevalancheDesktopMode = {
  enabled: boolean
  source: CodevalancheDesktopModeSource
  platform?: CodevalancheDesktopPlatform
}

type FolderCommand = DesktopWorkspaceFolderCommand | "pick_github_import_folder"
export type CodevalancheDesktopWorkspacePickerResult<K extends FolderCommand = FolderCommand> =
  | (SelectionSuccess<K> & { pickerProof?: Extract<SelectionSuccess<"pick_github_import_folder">, { canceled: false }>["pickerProof"]; error?: never; status?: never })
  | { ok: false; canceled: false; path: null; pickerProof?: never; status: "refused"; error: SelectionError<K> }
  | { ok: false; canceled: false; path: null; pickerProof?: never; status: "invalid" | "unavailable"; error: string }

type CodevalancheDesktopGlobalLike = {
  codevalancheDesktop?: {
    enabled?: unknown
    source?: unknown
    platform?: unknown
    pickWorkspaceFolder?: unknown
    pickGithubImportFolder?: unknown
    createWorkspaceFolder?: unknown
  }
  navigator?: {
    userAgent?: unknown
    platform?: unknown
  }
}

export function normalizeCodevalancheDesktopPlatform(platform: unknown): CodevalancheDesktopPlatform | undefined {
  const normalized = typeof platform === "string" ? platform.trim().toLowerCase() : platform
  switch (normalized) {
    case "win32":
    case "windows":
      return "windows"
    case "darwin":
    case "macos":
      return "macos"
    case "linux":
      return "linux"
    default:
      return undefined
  }
}

export async function pickCodevalancheDesktopWorkspaceFolderFromGlobal(
  globalLike: CodevalancheDesktopGlobalLike = globalThis as CodevalancheDesktopGlobalLike,
): Promise<CodevalancheDesktopWorkspacePickerResult<"pick_workspace_folder">> {
  return invokeCodevalancheDesktopWorkspaceFolderBridge(
    globalLike.codevalancheDesktop?.pickWorkspaceFolder,
    "Desktop workspace picker",
    "pick_workspace_folder",
  )
}

export async function createCodevalancheDesktopWorkspaceFolderFromGlobal(
  globalLike: CodevalancheDesktopGlobalLike = globalThis as CodevalancheDesktopGlobalLike,
): Promise<CodevalancheDesktopWorkspacePickerResult<"create_workspace_folder">> {
  return invokeCodevalancheDesktopWorkspaceFolderBridge(
    globalLike.codevalancheDesktop?.createWorkspaceFolder,
    "Desktop workspace codevalanche",
    "create_workspace_folder",
  )
}

/**
 * The native picker signs this result for the GitHub import route. The browser
 * may carry the opaque proof, but it cannot mint a proof for a path it chose.
 */
export async function pickCodevalancheDesktopGithubImportFolderFromGlobal(
  globalLike: CodevalancheDesktopGlobalLike = globalThis as CodevalancheDesktopGlobalLike,
): Promise<CodevalancheDesktopWorkspacePickerResult<"pick_github_import_folder">> {
  return invokeCodevalancheDesktopWorkspaceFolderBridge(
    globalLike.codevalancheDesktop?.pickGithubImportFolder,
    "Desktop GitHub import folder picker",
    "pick_github_import_folder",
  )
}

function invokeCodevalancheDesktopWorkspaceFolderBridge<K extends FolderCommand>(
  picker: unknown, label: string, command: K,
): Promise<CodevalancheDesktopWorkspacePickerResult<K>>
async function invokeCodevalancheDesktopWorkspaceFolderBridge(
  picker: unknown,
  label: string,
  command: FolderCommand,
): Promise<CodevalancheDesktopWorkspacePickerResult> {
  if (typeof picker !== "function") {
    return {
      ok: false,
      canceled: false,
      path: null,
      status: "unavailable",
      error: `${label} is not available.`,
    }
  }

  try {
    const result: unknown = await picker()
    // Keep the native readers off the web-only mode detection path.
    if (command === "pick_github_import_folder") {
      const { selectionReplies } = await import("../generated/contracts/desktop-host/selection.ts")
      const { readExactSerializableRecordOrNull } = await import("../core/readExactSerializableRecord.ts")
      const legacy = readExactSerializableRecordOrNull(result, ["ok", "canceled"])
      const answer = legacy?.ok === true && legacy.canceled === true
        ? { ok: true, canceled: true, path: null } : result
      if (selectionReplies.pick_github_import_folder(answer)) {
        if (!answer.ok) return { ok: false, status: "refused", error: answer.error, canceled: false, path: null }
        const { isCodevalancheDesktopHostGithubImportSelectionResult } =
          await import("./host-contract/codevalancheDesktopHostWorkspaceSelectionSchemas.ts")
        if (isCodevalancheDesktopHostGithubImportSelectionResult(answer)) return answer
      }
    } else {
      const { readDesktopWorkspaceFolder } = await import("../generated/contracts/desktop-host/index.ts")
      const answer = readDesktopWorkspaceFolder(command, result)
      if (answer.status === "accepted") return answer.value
      if (answer.status === "refused") return { ...answer, ok: false, canceled: false, path: null }
    }
    return {
      ok: false,
      canceled: false,
      path: null,
      status: "invalid",
      error: label + " returned an invalid response.",
    }
  } catch (error) {
    return {
      ok: false,
      canceled: false,
      path: null,
      status: "unavailable",
      error: error instanceof Error ? error.message : `${label} failed.`,
    }
  }
}

export function readCodevalancheDesktopModeFromGlobal(
  globalLike: CodevalancheDesktopGlobalLike = globalThis as CodevalancheDesktopGlobalLike,
): CodevalancheDesktopMode {
  const marker = globalLike.codevalancheDesktop
  if (marker?.enabled === true) {
    return {
      enabled: true,
      source: marker.source === "local-sidecar" ? "local-sidecar" : "electron",
      platform: normalizeCodevalancheDesktopPlatform(marker.platform),
    }
  }
  if (marker?.enabled === false) {
    return {
      enabled: false,
      source: "web-fallback",
    }
  }
  const userAgent = typeof globalLike.navigator?.userAgent === "string"
    ? globalLike.navigator.userAgent
    : ""
  if (/\bElectron\//i.test(userAgent)) {
    return {
      enabled: true,
      source: "electron",
      platform: normalizeCodevalancheDesktopPlatform(globalLike.navigator?.platform),
    }
  }

  return {
    enabled: false,
    source: "web-fallback",
  }
}

export function normalizeWorkspacePathForComparison(selectedPath: string): string {
  const trimmed = selectedPath.trim()
  const slashNormalized = trimmed.replace(/\\/g, "/")
  const hasUncPrefix = slashNormalized.startsWith("//")
  const pathBody = hasUncPrefix ? slashNormalized.slice(2) : slashNormalized
  const collapsed = `${hasUncPrefix ? "//" : ""}${pathBody.replace(/\/+/g, "/")}`.replace(/\/+$/, "")
  const shouldCompareCaseInsensitive = /^[a-z]:\//i.test(collapsed) || hasUncPrefix || trimmed.includes("\\")
  return shouldCompareCaseInsensitive ? collapsed.toLowerCase() : collapsed
}
