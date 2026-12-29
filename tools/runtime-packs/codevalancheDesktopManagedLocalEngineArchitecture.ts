import { findCodevalancheDesktopLocalAiCatalogModel } from "../../lib/desktop/codevalancheDesktopLocalAiCatalog.ts"
import { CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES } from "./codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts"

export function isCodevalancheEngineArchitectureRunnable(modelTag: string): boolean {
  const arch = findCodevalancheDesktopLocalAiCatalogModel(modelTag)?.architecture
  // Unknown architecture → assume runnable; the real load is the final check.
  if (!arch) return true
  return CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES.has(arch)
}
