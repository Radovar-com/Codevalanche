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
