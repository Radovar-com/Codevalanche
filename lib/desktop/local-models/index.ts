/** Browser-safe calculations; runtime and disk access use the server port. */
export * as modelFit from "./codevalancheDesktopLocalAiFit.ts"
export * as modelNames from "./codevalancheLocalModelDisplayName.ts"
export * as responseCaps from "./codevalancheLocalResponseCap.ts"
export { pickCodevalancheDiscoverVisionAdapter } from "./codevalancheDesktopLocalAiVisionAdapter.ts"
export { findCodevalancheDesktopLocalAiCatalogSelfDescriptionViolations } from "./codevalancheDesktopLocalAiCatalogSelfDescription.ts"
export { findCodevalancheDesktopLocalAiChatTemplateOverrideViolations } from "./codevalancheDesktopLocalAiChatTemplateOverride.ts"
export type { CodevalancheDesktopLocalAiChatTemplateOverride, CodevalancheDesktopLocalAiChatTemplateOverrideViolation } from "./codevalancheDesktopLocalAiChatTemplateOverride.ts"
export {
  detectCodevalancheDesktopLocalAiDiskFull,
  isCodevalancheDesktopLocalAiDiskFullError,
  resolveCodevalancheDesktopLocalAiDiskFullShortfallBytes,
} from "./codevalancheDesktopLocalAiDiskFull.ts"
export type { CodevalancheDesktopLocalAiInstallJobStatus } from "./codevalancheDesktopLocalAiJobs.ts"
export { isCodevalancheDesktopLocalAiInstalledLaunchWithheld, isCodevalancheDesktopLocalAiLaunchOfferable } from "./codevalancheDesktopLocalAiLaunchQualification.ts"
export type { CodevalancheDesktopLocalAiInstalledLaunch, CodevalancheDesktopLocalAiLaunchQualification } from "./codevalancheDesktopLocalAiLaunchQualification.ts"
export { CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, codevalancheLocalAiModelSettingsKey, serializeCodevalancheLocalAiSettingsCommand, validateCodevalancheLocalAiModelSettingsPatch } from "./codevalancheDesktopLocalAiModelRuntimeSettings.ts"
export type { CodevalancheLocalAiModelRuntimeSettings, CodevalancheLocalAiModelRuntimeSettingsEntry, CodevalancheLocalAiModelRuntimeWrite, CodevalancheLocalAiSampling } from "./codevalancheDesktopLocalAiModelRuntimeSettings.ts"
export { postCodevalancheDesktopLocalAi } from "./codevalancheDesktopLocalAiRequest.ts"
export { CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN, CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN, CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN } from "./codevalancheDesktopLocalAiRouteAction.ts"
export type { CodevalancheDesktopLocalAiRuntimeAction, CodevalancheDesktopLocalAiRuntimeCatalogModel, CodevalancheDesktopLocalAiStatus } from "./codevalancheDesktopLocalAiRuntime.ts"
export { CODEVALANCHE_LOCAL_AI_DEFAULT_IDLE_UNLOAD_SECONDS, CODEVALANCHE_LOCAL_AI_DEFAULT_LOAD_GUARDRAILS, CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS, CODEVALANCHE_LOCAL_AI_MAX_IDLE_UNLOAD_SECONDS, CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS } from "./codevalancheDesktopLocalAiRuntimeLimits.ts"
export type { CodevalancheDesktopFetchLike } from "./codevalancheDesktopLocalModelDiscoveryClient.ts"
export { formatCodevalancheLocalAiGigabytes, formatCodevalancheLocalAiTokenCount } from "./codevalancheLocalAiUnitFormat.ts"
export { formatCodevalancheLocalModelDisplayName } from "./codevalancheLocalModelDisplayName.ts"
export { CODEVALANCHE_ENGINE_CONTROL_KILL_SWITCH_PATH_ENV, CODEVALANCHE_LOCAL_RESPONSE_MAX_CAP, CODEVALANCHE_LOCAL_RESPONSE_MIN_CAP, isValidCodevalancheLocalResponseCap } from "./codevalancheLocalResponseCap.ts"
export { readModelThinkingSupport } from "./localModelThinking.ts"
export type { LocalExecutionReceipt } from "./localEngineExecutionReceipt.ts"
