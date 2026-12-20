import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheDesktopLocalAiProvider } from "../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { resolveCodevalancheContinueLocalCandidate } from "./codevalancheStudioContinueLocalOfferModel.ts"
import { isCodevalancheStudioModelHarnessExecutable, type CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"

export function selectQuotaRecoveryModels(options: readonly CodevalancheChatModelOption[], selectedId: string) {
  const selected = classifyCodevalancheModelSelection(selectedId)
  const local = resolveCodevalancheContinueLocalCandidate(options.filter(option => option.id !== selectedId))
  const canSwitchProvider = selected.kind === "qualified" && options.some(option => {
    const candidate = classifyCodevalancheModelSelection(option.id)
    return candidate.kind === "qualified" && candidate.driverId !== selected.driverId
      && !isCodevalancheDesktopLocalAiProvider(candidate.driverId)
      && !option.storedOnly && !option.isStaticPlaceholder && !option.harnessBindingUnavailable
      && option.providerStatus === "ready" && isCodevalancheStudioModelHarnessExecutable(option)
  })
  return { local, canSwitchProvider }
}
