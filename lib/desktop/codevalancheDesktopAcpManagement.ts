import type { CodevalancheProviderInstanceId } from "../ai/codevalancheProviderContracts.ts"

type AcpManagementTarget = {
  connectionId: CodevalancheProviderInstanceId
  expectedRevision: number
}

/** The shell's Rust ACP management route validates these requests. */
export type CodevalancheAcpManagementRequest = AcpManagementTarget & (
  | { action: "configure"; changes: { label?: string | undefined; enabledForNewRuns?: boolean | undefined } }
  | { action: "detach" }
  | { action: "probe" }
  | { action: "authenticate"; methodId: string }
)
