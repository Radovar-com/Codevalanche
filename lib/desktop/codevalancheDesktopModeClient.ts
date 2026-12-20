type CodevalancheDesktopModeSource = "electron" | "local-sidecar" | "web-fallback"
export type CodevalancheDesktopPlatform = "windows" | "macos" | "linux"

export type CodevalancheDesktopMode = {
  enabled: boolean
  source: CodevalancheDesktopModeSource
  platform?: CodevalancheDesktopPlatform
}

export type CodevalancheDesktopWorkspacePickerResult = {
  ok: boolean
  canceled: boolean
  path: string | null
  pickerProof?: string
  error?: string
}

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
): Promise<CodevalancheDesktopWorkspacePickerResult> {
  return invokeCodevalancheDesktopWorkspaceFolderBridge(
    globalLike.codevalancheDesktop?.pickWorkspaceFolder,
    "Desktop workspace picker",
  )
}

export async function createCodevalancheDesktopWorkspaceFolderFromGlobal(
  globalLike: CodevalancheDesktopGlobalLike = globalThis as CodevalancheDesktopGlobalLike,
): Promise<CodevalancheDesktopWorkspacePickerResult> {
  return invokeCodevalancheDesktopWorkspaceFolderBridge(
    globalLike.codevalancheDesktop?.createWorkspaceFolder,
    "Desktop workspace codevalanche",
  )
}

/**
 * The native picker signs this result for the GitHub import route. The browser
 * may carry the opaque proof, but it cannot mint a proof for a path it chose.
 */
export async function pickCodevalancheDesktopGithubImportFolderFromGlobal(
  globalLike: CodevalancheDesktopGlobalLike = globalThis as CodevalancheDesktopGlobalLike,
): Promise<CodevalancheDesktopWorkspacePickerResult> {
  return invokeCodevalancheDesktopWorkspaceFolderBridge(
    globalLike.codevalancheDesktop?.pickGithubImportFolder,
    "Desktop GitHub import folder picker",
  )
}

async function invokeCodevalancheDesktopWorkspaceFolderBridge(
  picker: unknown,
  label: string,
): Promise<CodevalancheDesktopWorkspacePickerResult> {
  if (typeof picker !== "function") {
    return {
      ok: false,
      canceled: false,
      path: null,
      error: `${label} is not available.`,
    }
  }

  try {
    const result = await picker()
    if (!result || typeof result !== "object") {
      return {
        ok: false,
        canceled: false,
        path: null,
        error: `${label} returned an invalid response.`,
      }
    }
    const candidate = result as {
      ok?: unknown
      canceled?: unknown
      path?: unknown
      pickerProof?: unknown
      error?: unknown
    }
    return {
      ok: candidate.ok === true,
      canceled: candidate.canceled === true,
      path: typeof candidate.path === "string" && candidate.path.trim() ? candidate.path.trim() : null,
      ...(typeof candidate.pickerProof === "string" && candidate.pickerProof.trim()
        ? { pickerProof: candidate.pickerProof.trim() }
        : {}),
      error: typeof candidate.error === "string" ? candidate.error : undefined,
    }
  } catch (error) {
    return {
      ok: false,
      canceled: false,
      path: null,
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
