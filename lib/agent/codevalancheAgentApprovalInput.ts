import { operationContracts } from "../generated/contracts/agent-actions/index.ts"

const limits = operationContracts["runs.approve"].policy.limits
const reason: { readonly value: number; readonly unit: "unicodeScalars" } = limits.denyReason

/** HTML maxLength counts UTF-16 units. The engine clips a reason by Unicode scalar value. */
export function limitApprovalReason(text: string): string {
  let end = 0, count = 0
  for (const point of text) {
    if (count === reason.value) break
    end += point.length
    count++
  }
  return text.slice(0, end)
}

export { isAgentActionTimeout as isDecisionTimeout } from "../generated/contracts/agent-actions/index.ts"
