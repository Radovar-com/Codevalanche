/** Managed native receipt. Planned and accepted fields are never promoted to
 * observed evidence when a runtime did not report them. */
type LocalExecutionShape = {
  readonly contextPerSlot: number
  readonly gpuLayers: number | null
  readonly kvCacheType: string | null
  readonly batchSize: number | null
}
export type LocalExecutionReceipt = {
  readonly version: 1
  readonly planId: string
  readonly artifactSha256: string
  readonly runtimeDescriptorSha256: string
  readonly runtimeVersion: string | null
  readonly templateSha256: string | null
  readonly planned: LocalExecutionShape
  readonly accepted: LocalExecutionShape & Readonly<Record<string, unknown>>
  readonly observed: LocalExecutionShape & Readonly<Record<string, unknown>>
  readonly contextProvenance: Readonly<Record<string, unknown>> | null
  readonly spans: readonly Readonly<Record<string, unknown>>[]
}
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0
function shape(value: unknown): LocalExecutionShape | null {
  const record = object(value)
  if (!record || !positive(record.contextPerSlot)) return null
  return {
    contextPerSlot: record.contextPerSlot,
    gpuLayers: Number.isSafeInteger(record.gpuLayers) && (record.gpuLayers as number) >= 0 ? record.gpuLayers as number : null,
    kvCacheType: typeof record.kvCacheType === "string" && /^(f16|q8_0|q4_0)$/.test(record.kvCacheType) ? record.kvCacheType : null,
    batchSize: positive(record.batchSize) ? record.batchSize : null,
  }
}
export function readLocalExecutionReceipt(value: unknown): LocalExecutionReceipt | null {
  const record = object(value)
  if (!record || record.version !== 1 || !digest(record.planId) || !digest(record.artifactSha256)
    || !digest(record.runtimeDescriptorSha256)) return null
  const planned = shape(record.planned), accepted = shape(record.accepted), observed = shape(record.observed)
  if (!planned || !accepted || !observed || object(record.observed)?.source !== "llama_startup_stderr"
    || observed.contextPerSlot !== accepted.contextPerSlot || accepted.contextPerSlot !== planned.contextPerSlot) return null
  for (const key of ["gpuLayers", "kvCacheType", "batchSize"] as const) {
    if (observed[key] !== null && observed[key] !== accepted[key]) return null
  }
  return {
    version: 1, planId: record.planId, artifactSha256: record.artifactSha256,
    runtimeDescriptorSha256: record.runtimeDescriptorSha256,
    runtimeVersion: typeof record.runtimeVersion === "string" && record.runtimeVersion.length <= 64 ? record.runtimeVersion : null,
    templateSha256: digest(record.templateSha256) ? record.templateSha256 : null,
    planned, accepted: { ...object(record.accepted), ...accepted }, observed: { ...object(record.observed), ...observed },
    contextProvenance: object(record.contextProvenance),
    spans: Array.isArray(record.spans) ? record.spans.map(object).filter((span): span is Record<string, unknown> => span !== null) : [],
  }
}
