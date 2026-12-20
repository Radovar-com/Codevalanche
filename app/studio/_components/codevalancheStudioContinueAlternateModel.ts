import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheDesktopLocalAiProvider } from "../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"

type LimitFlags = Readonly<Record<string, { severity: "reached" }>>

export function isCodevalancheAlternateModelCandidate(
  option: CodevalancheChatModelOption,
  failedModelId: string,
  limitFlags: LimitFlags = {},
): boolean {
  const failed = classifyCodevalancheModelSelection(failedModelId)
  const selected = classifyCodevalancheModelSelection(option.id)
  const choice = option.modelChoice
  if (failed.kind !== "qualified" || selected.kind !== "qualified" || !choice) return false
  if (selected.driverId === failed.driverId || option.id === failedModelId || limitFlags[selected.driverId]) return false
  if (choice.driverId !== selected.driverId || choice.modelId !== selected.modelId || !choice.connectionId?.trim() || !choice.harnessId) return false
  if (option.providerStatus !== "ready" || option.isStaticPlaceholder || option.storedOnly
    || option.localLaunch === "not_admitted" || option.harnessBindingUnavailable) return false
  if (isCodevalancheDesktopLocalAiProvider(selected.driverId) && !option.isLocalOfflineCapable) return false
  if (option.connections?.length && !option.connections.some(account => account.connectionId === choice.connectionId)) return false
  return option.harnessAvailability?.some(entry => entry.harnessId === choice.harnessId && entry.executable) === true
}

export function resolveCodevalancheAlternateModel(
  options: readonly CodevalancheChatModelOption[],
  failedModelId: string,
  limitFlags: LimitFlags = {},
): CodevalancheChatModelOption | null {
  return options.find(option => isCodevalancheAlternateModelCandidate(option, failedModelId, limitFlags)) ?? null
}
