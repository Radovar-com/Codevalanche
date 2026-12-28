import type { CodevalancheRuntimeEnvelope, RuntimeWireInteger } from "../runtime/runtimeConvergenceWire.ts"

type CodevalancheAgentToolOperationAuthority = Readonly<{
  state: "not_required" | "not_evaluated" | "granted" | "denied"
  grantRef: string | null
}>

type CodevalancheAgentToolOperationBudget = Readonly<{
  snapshotEventSeq: RuntimeWireInteger | null
  exhausted: boolean
}>

type CodevalancheAgentToolOperationOutcome =
  | "pending"
  | "success"
  | "rejected"
  | "cancelled"
  | "timed_out"
  | "failed"
  | "interrupted"

type CodevalancheAgentToolOperationContext = Readonly<{
  version: 1
  operationId: string
  authority: CodevalancheAgentToolOperationAuthority
  budget: CodevalancheAgentToolOperationBudget
  deadlineAt: string | null
  cancelEpoch: RuntimeWireInteger
  outcome: CodevalancheAgentToolOperationOutcome
}>

export type CodevalancheAgentToolOperationEnvelope = CodevalancheRuntimeEnvelope<CodevalancheAgentToolOperationContext>
