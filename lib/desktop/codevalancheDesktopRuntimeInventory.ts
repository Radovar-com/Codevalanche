/** Renderer contract for the native Rust inventory. No Node implementation is imported. */
import type { RuntimeInventory } from "../generated/contracts/workspace-routes/provider-displays.ts"
import type { CodevalancheDesktopAiProviderKind } from "./codevalancheDesktopProviderCatalog.ts"
import type { CodevalancheDesktopCliId, CodevalancheDesktopCliQualification, CodevalancheDesktopCliUpdateRoute } from "./codevalancheDesktopCliQualification.ts"
import type { CodevalancheDesktopCliUpdateAvailability, CodevalancheDesktopCliRecommendation } from "./codevalancheDesktopCliUpdateAvailability.ts"
import type { CodevalancheDesktopProviderActivation, CodevalancheDesktopProviderReadiness, CodevalancheDesktopRuntimeProviderStatus } from "./codevalancheDesktopSettings.ts"
import type { CodevalancheDesktopSettingsAuthorityState, CodevalancheDesktopSettingsLoadSource, CodevalancheDesktopSettingsLoadState } from "./codevalancheDesktopSettingsLoader.ts"

type CodevalancheDesktopRuntimeInventoryConnectionMethod =
  | "api_key"
  | "cli_session"
  | "local"

export type CodevalancheDesktopRuntimeInventoryCli = {
  readonly cliId: CodevalancheDesktopCliId
  readonly label: string
  readonly state: CodevalancheDesktopCliQualification["state"]
  readonly executablePath: string | null
  readonly executableRole: string
  readonly signInExecutablePath: string | null
  readonly runtimeRouteNote: string | null
  readonly discoverySource: CodevalancheDesktopCliQualification["discoverySource"]
  readonly discoveryTrail: CodevalancheDesktopCliQualification["discoveryTrail"]
  readonly detectedVersion: string | null
  readonly compatibility: CodevalancheDesktopCliQualification["compatibility"]
  readonly readiness: CodevalancheDesktopCliQualification["readiness"]
  readonly remediation: CodevalancheDesktopCliQualification["remediation"]
  readonly checkedAt: string
  readonly error: string | null
  readonly update: CodevalancheDesktopCliUpdateAvailability | null
  readonly qualifiedTarget?: string | null
  readonly installableNewer?: boolean
  readonly recommendation?:CodevalancheDesktopCliRecommendation|null
  readonly runtimeSource?:"bundled"|"active-pack"
  readonly runtimeFallbackReason?:"runtime_pack_verification_failed"
  readonly updateRoute: CodevalancheDesktopCliUpdateRoute
  readonly updateRunnable: boolean
}

export type CodevalancheDesktopRuntimeInventoryProvider = {
  readonly providerId: string
  readonly label: string
  readonly kind: CodevalancheDesktopAiProviderKind
  readonly connectionMethod: CodevalancheDesktopRuntimeInventoryConnectionMethod
  readonly catalog: {
    readonly secretRequired: boolean
    readonly apiKeyEnvironmentVariable: string | null
    readonly capabilities: readonly string[]
  }
  readonly settings: {
    readonly activation: CodevalancheDesktopProviderActivation
    readonly configured: boolean
    readonly effectiveEnabled: boolean
    readonly secretConfigured: boolean
  }
  readonly effectiveReadiness: CodevalancheDesktopProviderReadiness
  readonly runtime: CodevalancheDesktopRuntimeProviderStatus | null
  readonly cli: CodevalancheDesktopRuntimeInventoryCli | null
  // #102 (owner, 11 Oct 2026): the Codex "permission contract" published here
  // (default `never:read-only`) was read by nobody and contradicted #54; the
  // picker reads Codex's own profiles (`permissionProfile/list`) instead.
}

export type CodevalancheDesktopRuntimeInventory = RuntimeInventory<{
  readonly source: CodevalancheDesktopSettingsLoadSource
  readonly state: CodevalancheDesktopSettingsLoadState
  readonly authority: CodevalancheDesktopSettingsAuthorityState
}, CodevalancheDesktopRuntimeInventoryProvider>
