import type { TargetExecutionSnapshot } from "../projects/codevalancheProjectsContracts.ts"

/** Private server metadata, never model arguments, MCP configuration or portable text. */
export type CodevalancheProjectsNativeAttemptDescriptor = Readonly<{
  v: 1; mode: "fresh_portable"; operationId: string; planHash: string
  runId: string; workspaceId: string; conversationId: string; target: TargetExecutionSnapshot
  offerRevision: string; contextManifestRef: string; contextManifestDigest: string
  projectionText: string; projectionDigest: string; projectionBytes: number
  /** Private telemetry writer; authentic observations only, never an execution grant. */
  recordNativeFact?(fact: Readonly<Record<string, unknown>>): string
  /** Current context-read/source fence retained through asynchronous native preparation. */
  verifyInputCurrent?(): boolean
  /** Refusal-only fence before native retirement/spawn/write; not ongoing context authority. */
  assertFreshRecipientAvailable?(): void
  /** Current server readback of an adopted HTTP owner input; never serialized or model authored. */
  ownerInputProof?: Readonly<{ receiptRef: string; inputSha256: string; verifyInput(input: unknown): boolean }>
  lineage?: Readonly<{ previousRunId?: string; previousAttemptRef?: string; previousSessionKeyRef?: string }>
}>
