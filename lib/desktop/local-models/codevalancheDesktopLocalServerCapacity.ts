/** A metadata observation is not a lease on an external server. It is scoped
 * to the endpoint/model and the fresh admission read that produced it. */
export type CodevalancheLocalServerCapacity = {
  readonly state: "observed" | "unknown"
  readonly endpoint: string
  readonly modelId: string
  readonly loadGeneration: string | null
  readonly observedAtMs: number
  readonly windowTokens: number | null
  readonly source: "models.loaded_context_length" | "metadata_absent"
}
export const CODEVALANCHE_LOCAL_SERVER_ADMISSION_DEADLINE_MS = 5000

/** A response delayed beyond the admission operation must be observed again.
 * Unknown never inherits the cloud window or a previous endpoint's reading. */
export function projectCodevalancheLocalServerCapacity(input: {
  readonly capacity?: CodevalancheLocalServerCapacity
  readonly baseUrl: string
  readonly modelId: string
  readonly nowMs?: number
  readonly loadGeneration?: string
}) {
  const capacity = input.capacity
  let endpoint = ""
  try {
    endpoint = new URL(input.baseUrl).href.replace(/\/+$/u, "")
    if (!endpoint.endsWith("/v1")) endpoint += "/v1"
  } catch { /* Invalid is unknown. */ }
  const age = (input.nowMs ?? Date.now()) - (capacity?.observedAtMs ?? Number.NEGATIVE_INFINITY)
  const valid = capacity?.state === "observed" && capacity.endpoint === endpoint && capacity.modelId === input.modelId
    && capacity.source === "models.loaded_context_length"
    && age >= 0 && age <= CODEVALANCHE_LOCAL_SERVER_ADMISSION_DEADLINE_MS
    && Number.isSafeInteger(capacity.windowTokens) && (capacity.windowTokens ?? 0) > 0
    && (input.loadGeneration === undefined || input.loadGeneration === capacity.loadGeneration)
  return { effectiveWindowTokens: valid ? capacity!.windowTokens : null, maxWindowTokens: null,
    ...(capacity ? { capacityObservation: { ...capacity, ...(valid ? {} : { state: "unknown" as const, windowTokens: null,
      invalidatedReason: capacity.state === "unknown" ? "metadata_absent"
        : capacity.endpoint !== endpoint || capacity.modelId !== input.modelId
          || (input.loadGeneration !== undefined && capacity.loadGeneration !== input.loadGeneration) ? "identity_changed"
          : age < 0 || age > CODEVALANCHE_LOCAL_SERVER_ADMISSION_DEADLINE_MS ? "observation_expired" : "capacity_invalid" }) } } : {}) }
}
