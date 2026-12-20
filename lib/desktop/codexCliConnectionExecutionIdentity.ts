import { createHash } from "node:crypto"
import type { CodevalancheConnectionRunLease } from "./codevalancheConnectionsRuntimeBindings.ts"

/** Native continuity follows execution authority, independently of display/admission metadata. */
export function fingerprintCodexManagedConnectionExecution(input: {
  lease: CodevalancheConnectionRunLease
  route: "openai_api_key" | "vendor_api_gateway"
  baseUrl: string
  credential: string
}): string {
  const { lease } = input
  return createHash("sha256").update(JSON.stringify([
    "codevalanche-codex-managed-execution/v1", lease.connectionId, lease.providerId,
    lease.activation.storeEpoch, lease.activation.credentialRef,
    lease.activation.policyId, lease.activation.policyRevision,
    input.route, input.baseUrl, createHash("sha256").update(input.credential).digest("hex"),
  ])).digest("hex")
}
