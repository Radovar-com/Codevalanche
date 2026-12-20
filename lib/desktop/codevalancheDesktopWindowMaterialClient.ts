export type CodevalancheDesktopWindowMaterial = "opaque" | "translucent"

type CodevalancheDesktopWindowMaterialGlobalLike = {
  codevalancheDesktop?: {
    capabilities?: { windowMaterial?: unknown }
    windowMaterial?: {
      set?: (material: CodevalancheDesktopWindowMaterial, backgroundColor: string) => void
    }
  }
}

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i

/** True only when the Electron preload exposed the native macOS bridge. */
export function isCodevalancheDesktopWindowMaterialSupported(
  globalLike: CodevalancheDesktopWindowMaterialGlobalLike = globalThis as CodevalancheDesktopWindowMaterialGlobalLike,
): boolean {
  return globalLike.codevalancheDesktop?.capabilities?.windowMaterial === true
    && typeof globalLike.codevalancheDesktop.windowMaterial?.set === "function"
}

/**
 * Ask the trusted Electron main process to update macOS vibrancy. Browser,
 * Windows and Linux callers all fail closed; none receive a fake translucency
 * effect without a native surface underneath it.
 */
export function setCodevalancheDesktopWindowMaterialFromGlobal(
  material: CodevalancheDesktopWindowMaterial,
  backgroundColor: string,
  globalLike: CodevalancheDesktopWindowMaterialGlobalLike = globalThis as CodevalancheDesktopWindowMaterialGlobalLike,
): boolean {
  const bridge = globalLike.codevalancheDesktop?.windowMaterial
  if (!isCodevalancheDesktopWindowMaterialSupported(globalLike) || typeof bridge?.set !== "function") {
    return false
  }
  if (!HEX_COLOR_RE.test(backgroundColor)) return false
  bridge.set(material === "translucent" ? "translucent" : "opaque", backgroundColor.toLowerCase())
  return true
}
