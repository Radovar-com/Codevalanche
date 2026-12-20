import {
  applicationErrorResponse,
  presentApplicationError,
  type ApplicationErrorInfo,
} from "../../errors/applicationError.ts"
import { localAiApplicationError } from "../../desktop/codevalancheDesktopLocalAiErrors.ts"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings,
} from "../../localization/codevalancheSettingsLocalization.ts"

export function codevalancheDesktopLocalAiErrorInfo(value: unknown): ApplicationErrorInfo {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : null
  const input = record?.errorInfo ?? record?.error ?? value
  if (input === "engine_route_not_found") {
    return {
      code: input,
      area: "local-models",
      messageKey: "errors.localModels.invalid",
      retryable: false,
    }
  }
  return applicationErrorResponse(localAiApplicationError(input)).errorInfo
}

function localAiSettingsErrorKey(code: string, messageKey: ApplicationErrorInfo["messageKey"]) {
  if (code === "registry_source_not_gguf") return "settings.localModels.onlyGgufFiles"
  if (code === "runtime_pack_offline") return "settings.localModels.inferenceRuntimeOfflineError"
  return messageKey
}

/** A descriptor keeps Settings banners translated when the UI locale changes. */
export function createCodevalancheDesktopLocalAiErrorMessage(value: unknown) {
  const { code, messageKey } = codevalancheDesktopLocalAiErrorInfo(value)
  return createCodevalancheSettingsMessage(localAiSettingsErrorKey(code, messageKey))
}

/** Older servers and fetch/JSON exceptions use the same safe fallback. */
export function presentCodevalancheDesktopLocalAiError(value: unknown): string {
  const info = codevalancheDesktopLocalAiErrorInfo(value)
  return presentApplicationError(info, key => translateCodevalancheSettings(localAiSettingsErrorKey(info.code, key)))
}
