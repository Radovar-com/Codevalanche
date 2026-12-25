import { translateCodevalancheSettings as settingsT } from "../localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheProviderConnectionStatus } from "./codevalancheProviderConnectionStatus.ts"
import type { CodevalancheRuntimePackActivationRefusal } from "./runtimePackActivation.ts"

/**
 * The sentences a reader sees for a provider connection and for a refused
 * runtime-pack install. They are chosen by the CLOSED kind / code, never by the
 * English `message`, `remediation`, `reason` or `detail` the logic records for
 * logs and tests: those carry ids, file names and revisions that must not reach
 * the interface, and are English whatever the reader's language.
 */
export function describeCodevalancheProviderConnection(status: Pick<CodevalancheProviderConnectionStatus, "kind">): string {
  switch (status.kind) {
    case "checking": return settingsT("settings.providers.connection.checking")
    case "runnable": return settingsT("settings.providers.connection.runnable")
    case "needs-auth": return settingsT("settings.providers.connection.needsAuth")
    case "needs-scope": return settingsT("settings.providers.connection.needsScope")
    case "not-installed": return settingsT("settings.providers.connection.notInstalled")
    case "disabled": return settingsT("settings.providers.connection.disabled")
    case "stale": return settingsT("settings.providers.connection.stale")
    case "unknown-driver": return settingsT("settings.providers.readiness.unknownProvider")
    default: return settingsT("settings.providers.connection.unavailable")
  }
}

/** Why no plan is shown: one sentence, whatever free text the producer recorded. */
export function describeCodevalancheProviderPlanAbsent(): string {
  return settingsT("settings.providers.connection.planUnavailable")
}

/** A refused runtime-pack install or update, in the reader's words; the detail stays in the log. */
export function describeCodevalancheRuntimePackRefusal(code: CodevalancheRuntimePackActivationRefusal): string {
  switch (code) {
    case "signature_invalid": return settingsT("settings.runtimePack.refusal.signature_invalid")
    case "descriptor_invalid": return settingsT("settings.runtimePack.refusal.descriptor_invalid")
    case "payload_invalid": return settingsT("settings.runtimePack.refusal.payload_invalid")
    case "rollback_refused": return settingsT("settings.runtimePack.refusal.rollback_refused")
    case "canary_failed": return settingsT("settings.runtimePack.refusal.canary_failed")
    case "canary_timed_out": return settingsT("settings.cli.failure.checkTimedOut")
    case "archive_invalid": return settingsT("settings.runtimePack.refusal.archive_invalid")
    case "download_failed": return settingsT("settings.runtimePack.refusal.download_failed")
    case "extraction_failed": return settingsT("settings.runtimePack.refusal.extraction_failed")
    case "publisher_invalid": return settingsT("settings.runtimePack.refusal.publisher_invalid")
    case "runtime_pack_busy": return settingsT("settings.runtimePack.refusal.runtime_pack_busy")
    default: return settingsT("settings.runtimePack.refusal.payload_invalid")
  }
}
