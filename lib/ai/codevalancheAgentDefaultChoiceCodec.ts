import { isCodevalancheProviderDriverId } from "./providerIdentity.ts"
import { CODEVALANCHE_HARNESS_IDS } from "./codevalancheHarnessIds.ts"
import type { CodevalancheAgentDefaultChoice, CodevalancheConnectionId } from "./codevalancheProviderContracts.ts"

export class CodevalancheAgentDefaultChoiceError extends Error {
  readonly code: "invalid_model_choice" | "native_default_attestation_required" | "native_default_route_unqualified"
  constructor(code: CodevalancheAgentDefaultChoiceError["code"]) {
    super(code)
    this.code = code
    this.name = "CodevalancheAgentDefaultChoiceError"
  }
}

const fields = new Set(["kind", "connectionId", "driverId", "harnessId", "harnessConnectionId", "nativeDefaultRef", "configurationRevision", "options"])
const harnesses: ReadonlySet<string> = new Set(CODEVALANCHE_HARNESS_IDS)
const reference = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128 && value === value.trim()
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && !(value instanceof Date) && !(value instanceof Map) && !(value instanceof Set)
    && !("then" in value && "catch" in value && typeof value.then === "function" && typeof value.catch === "function")
}

/** One strict descriptive decoder for wire schemas and observer-safe recovery. Grants no authority. */
export function decodeCodevalancheAgentDefaultChoice(value: unknown): CodevalancheAgentDefaultChoice | null {
  try {
    if (!record(value) || value.kind !== "agent_default") return null
    if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !fields.has(key))) return null
    for (const key in value) if (!fields.has(key)) return null
    if (!reference(value.connectionId) || !isCodevalancheProviderDriverId(value.driverId)
      || typeof value.harnessId !== "string" || !harnesses.has(value.harnessId)
      || (value.nativeDefaultRef !== undefined && !reference(value.nativeDefaultRef))
      || (value.configurationRevision !== undefined && (!Number.isSafeInteger(value.configurationRevision) || (value.configurationRevision as number) <= 0))
      || (value.harnessConnectionId !== undefined && value.harnessConnectionId !== value.connectionId)
      || (value.options !== undefined && !record(value.options))) return null
    let options: Record<string, unknown> | undefined
    if (value.options !== undefined) {
      options = {}
      for (const key in value.options as Record<string, unknown>) {
        // Record decoding preserves opaque entries without changing the object prototype.
        if (key !== "__proto__") Object.defineProperty(options, key, { value: (value.options as Record<string, unknown>)[key], enumerable: true, writable: true, configurable: true })
      }
    }
    return structuredClone({
      kind: "agent_default", connectionId: value.connectionId as CodevalancheConnectionId, driverId: value.driverId,
      harnessId: value.harnessId as CodevalancheAgentDefaultChoice["harnessId"],
      ...("options" in value ? { options } : {}),
    })
  } catch { return null }
}
