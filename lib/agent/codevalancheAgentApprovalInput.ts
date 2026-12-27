import { limitTypedScalars, limitUnicodeScalars } from "../limitUnicodeScalars.ts"
import { operationContracts } from "../generated/contracts/agent-actions/index.ts"

const limits = operationContracts["runs.approve"].policy.limits
const reason: { readonly value: number; readonly unit: "unicodeScalars" } = limits.denyReason

/** HTML maxLength counts UTF-16 units. The engine clips a reason by Unicode scalar value. */
export function limitApprovalReason(text: string): string {
  return limitUnicodeScalars(text, reason.value)
}

export function limitTypedApprovalReason(field: Parameters<typeof limitTypedScalars>[0]): string {
  return limitTypedScalars(field, reason.value)
}

export { isAgentActionTimeout as isDecisionTimeout } from "../generated/contracts/agent-actions/index.ts"
