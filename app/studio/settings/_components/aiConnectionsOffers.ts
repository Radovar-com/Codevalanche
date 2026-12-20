import { listCodevalancheDesktopAiProviders } from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS, type CodevalancheConnectionCredentialProviderId, type CodevalancheConnectionConfigPatch } from "../../../../lib/ai/codevalancheConnectionsContracts.ts"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheDesktopRuntimeInventoryCli } from "../../../../lib/desktop/codevalancheDesktopRuntimeInventory.ts"
import type { CodevalancheDesktopSettingsProviderRow } from "../../_components/codevalancheDesktopSettingsPanelModel.ts"
import type { CodevalancheNativeSetupSource } from "../../../../lib/ai/codevalancheNativeSetupContracts.ts"
import type { AiConnectionsOffer, AiConnectionsResult } from "./aiConnectionsUiContracts.ts"
import { createCodevalancheSettingsMessage as message, translateCodevalancheSettings as t } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { findCodevalancheHarness } from "../../../../lib/ai/codevalancheHarnessRegistry.ts"
import { hasCodevalancheDesktopCliRowBoundSignInExecutable } from "../../../../lib/desktop/codevalancheDesktopCliQualification.ts"
import { resolveCodevalancheProviderOfficialActionFamily } from "./codevalancheProviderOfficialActions.ts"

type Cli = Pick<CodevalancheDesktopRuntimeInventoryCli, "cliId" | "state" | "executablePath" | "signInExecutablePath" | "compatibility" | "label">
function installed(cli: Cli) {
  return !!cli.executablePath && ["ready", "installed", "auth_required"].includes(cli.state)
    && cli.compatibility.kind !== "unsupported" && cli.compatibility.kind !== "version_unreadable"
}
export function canReconnectAiConnection(entry: CodevalancheConfiguredConnection, clis: readonly Cli[]): boolean {
  if (entry.kind === "native_account" && (entry.driverId === "zai-plan" || entry.driverId === "gemini")) return true
  const cliId = entry.harnessId ? findCodevalancheHarness(entry.harnessId)?.version.cliId : entry.driverId === "kimi" ? "kimi" : null
  return !!cliId && clis.some(cli => cli.cliId === cliId && installed(cli)
    && (cliId !== "kimi" || hasCodevalancheDesktopCliRowBoundSignInExecutable(cli)))
}
type Input = {
  entries: readonly CodevalancheConfiguredConnection[]; clis: readonly Cli[]; localRows: readonly CodevalancheDesktopSettingsProviderRow[]
  apiAvailable: boolean
  createApi: (provider: CodevalancheConnectionCredentialProviderId, label: string, secret: string, runConfig?: CodevalancheConnectionConfigPatch["runConfig"]) => Promise<AiConnectionsResult>
  managedLogin: (harness: "codex" | "claude-code", label: string) => Promise<AiConnectionsResult>
  nativeSetup: (source: CodevalancheNativeSetupSource) => Promise<AiConnectionsResult>
  configureLocal: (row: CodevalancheDesktopSettingsProviderRow, endpoint: string, label: string) => Promise<AiConnectionsResult>
}
/** Offers describe only shipped actions, never a credential/execution qualification. */
export function buildAiConnectionsOffers(input: Input): readonly AiConnectionsOffer[] {
  const providers = listCodevalancheDesktopAiProviders()
  const existing = (driverId: string) => input.entries.filter(entry => entry.driverId === driverId).map(entry => entry.connectionId)
  const offers: AiConnectionsOffer[] = []
  if (input.apiAvailable) for (const provider of providers) {
    const id = CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS.find(id => id === provider.id)
    if (provider.kind !== "remote_api" || !id || id === "openai-compatible-cloud") continue
    const officialFamily = resolveCodevalancheProviderOfficialActionFamily(provider.id)
    offers.push({ id: `api:${id}`, driverId: provider.id, category: "api_key", title: id === "anthropic" ? t("settings.aiConnections.anthropicApiKeyTitle") : provider.label,
      description: message("settings.aiConnections.connectDescription"), method: "api_key", supportsAdditional: true,
      ...(officialFamily ? { officialHelp: { familyId: officialFamily, action: "api_key_help" as const } } : {}),
      existingConnectionIds: input.entries.filter(entry => entry.kind === "api_key" && entry.driverId === id).map(entry => entry.connectionId),
      connect: values => values.method === "api_key" ? input.createApi(id, values.label, values.secret) : Promise.reject(new Error("connection_method_mismatch")) })
  }
  if (input.apiAvailable) offers.push({ id: "api:openai-compatible-cloud", driverId: "openai-compatible-cloud", category: "api_key",
    title: t("settings.aiConnections.compatibleCloudTitle"), description: message("settings.aiConnections.compatibleCloudDescription"),
    method: "api_key", requiresEndpoint: true, advancedOnly: true, supportsAdditional: true,
    existingConnectionIds: existing("openai-compatible-cloud"),
    connect: values => values.method === "api_key" && values.runConfig
      ? input.createApi("openai-compatible-cloud", values.label, values.secret, values.runConfig)
      : Promise.reject(new Error("connection_method_mismatch")) })
  for (const cli of input.clis) {
    if (!installed(cli)) continue
    if (cli.cliId === "codex" || cli.cliId === "claude") {
      const harness = cli.cliId === "codex" ? "codex" : "claude-code"
      const driver = cli.cliId === "codex" ? "codex" : "anthropic-cli"
      offers.push({ id: `account:${harness}`, driverId: driver, category: "agents", title: providers.find(row => row.id === driver)?.label ?? cli.label,
        description: message("settings.aiConnections.connectDescription"), method: "official_login", nameField: { maxLength: 64 },
        ...(harness === "codex" ? { submitLabel: message("settings.providers.signInWithChatGpt") } : {}),
        existingConnectionIds: existing(driver), supportsAdditional: true,
        connect: values => input.managedLogin(harness, values.label) })
    } else if (cli.cliId === "kimi" && hasCodevalancheDesktopCliRowBoundSignInExecutable(cli) || cli.cliId === "zcode" || cli.cliId === "gemini") {
      const source = cli.cliId === "kimi" ? "kimi-primary" : cli.cliId === "gemini" ? "gemini-primary" : "zcode-primary"
      const driver = cli.cliId === "kimi" ? "kimi" : cli.cliId === "gemini" ? "gemini" : "zai-plan"
      offers.push({ id: `native:${source}`, driverId: driver, category: driver === "kimi" ? "sign_in" : "agents", title: providers.find(row => row.id === driver)?.label ?? cli.label,
        description: message("settings.aiConnections.connectDescription"), method: "official_login", nameField: false,
        existingConnectionIds: existing(driver), supportsAdditional: false, connect: () => input.nativeSetup(source) })
    }
  }
  for (const row of input.localRows) {
    offers.push({ id: `local:${row.providerId}`, driverId: row.providerId as CodevalancheConfiguredConnection["driverId"], category: "local", title: row.label,
      description: message("settings.aiConnections.endpointDescription"), method: "local", requiresEndpoint: true,
      endpoint: row.endpointValue || row.endpointPlaceholder, existingConnectionIds: existing(row.providerId), supportsAdditional: false,
      connect: values => values.method === "local" ? input.configureLocal(row, values.endpoint, values.label) : Promise.reject(new Error("connection_method_mismatch")) })
  }
  return offers
}
