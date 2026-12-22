import { resolveCodevalancheLocalRuntimeModel } from "../codevalancheDesktopLocalRuntimeModelResolution.ts"
import { CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES } from "./codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts"
export { CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES } from "./codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts"


export function isCodevalancheEngineArchitectureRunnable(modelTag: string): boolean {
  // F1: an import's header-read architecture passes the same gate as catalog
  // architectures; a tag neither side knows keeps the unknown-arch optimism.
  const arch = resolveCodevalancheLocalRuntimeModel(modelTag)?.model.architecture
  // Unknown architecture → assume runnable; the real load is the final check.
  if (!arch) return true
  return CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES.has(arch)
}

export function buildCodevalancheEngineArchitectureUnavailableReason(modelLabel: string): string {
  return `No compatible local engine has been verified for ${modelLabel}.`
}
