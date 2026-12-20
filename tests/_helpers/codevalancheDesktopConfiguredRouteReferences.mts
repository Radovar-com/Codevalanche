import { CODEVALANCHE_HARNESS_REGISTRY } from "../../lib/ai/codevalancheHarnessRegistry.ts"
import { resolveCodevalancheProviderDriverAlias } from "../../lib/ai/providerIdentity.ts"
import type { CodevalancheConfiguredConnection } from "../../lib/ai/codevalancheConfiguredConnections.ts"

/** Only descriptive references to existing driver/harness declarations. */
export function codevalancheConfiguredRouteReferences(driverId: string, kind: CodevalancheConfiguredConnection["kind"],
  harnessId: CodevalancheConfiguredConnection["harnessId"]): NonNullable<CodevalancheConfiguredConnection["routeReferences"]> {
  const driver = resolveCodevalancheProviderDriverAlias(driverId)
  if (!driver) return []
  const routes: NonNullable<CodevalancheConfiguredConnection["routeReferences"]> = []
  if (kind === "api_key" || kind === "local") routes.push({ surface: "text_chat", harnessId: null, evidence: "descriptor", qualification: "unverified" })
  for (const descriptor of CODEVALANCHE_HARNESS_REGISTRY) {
    if (descriptor.integration !== "integrated" || descriptor.packagedAvailability === "development_only") continue
    const declared = harnessId ? descriptor.id === harnessId : kind === "local"
      ? descriptor.bindings.localDispatchDriverIds.includes(driver) : descriptor.bindings.compatibleCloudDriverIds.includes(driver)
    if (declared) routes.push({ surface: "external_agent", harnessId: descriptor.id, evidence: "descriptor", qualification: "unverified" })
  }
  return routes
}
