import type { CodevalancheDesktopLocalAiRuntimeCatalogModel } from "@/lib/desktop/local-models/index.ts"

/**
 * The visible engine card is gone by design: installing a model sets up the
 * engine on the same click, and engine repair lives in the page-level banner.
 * What remains here are the two pseudo-model factories the Local Models
 * section posts engine-scoped actions with.
 */

export function createCodevalancheLocalAiEngineInstallerModel(): CodevalancheDesktopLocalAiRuntimeCatalogModel {
  return {
    id: "codevalanche-local-engine-installer",
    providerId: "creator-local",
    tag: "",
    modelId: "",
    label: "Local AI",
    role: "fallback",
    roleLabel: "Local engine",
    category: "recommended",
    hardwareLabel: "Windows",
    contextLabel: "Engine",
    approximateSizeLabel: "",
    downloadable: false,
    cloudOnly: false,
    installed: false,
  }
}

export function createCodevalancheLocalAiEngineModel(): CodevalancheDesktopLocalAiRuntimeCatalogModel {
  return {
    id: "codevalanche-local-engine",
    providerId: "creator-local",
    tag: "codevalanche-engine",
    modelId: "codevalanche-engine",
    label: "Codevalanche Local AI Engine",
    role: "fallback",
    roleLabel: "Local engine",
    category: "recommended",
    hardwareLabel: "Windows",
    contextLabel: "Engine",
    approximateSizeLabel: "",
    downloadable: false,
    cloudOnly: false,
    installed: true,
  }
}
