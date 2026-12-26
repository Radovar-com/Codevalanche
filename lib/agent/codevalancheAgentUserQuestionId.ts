import { operationContracts } from "../generated/contracts/agent-actions/index.ts"

export function validQuestionId(id: string): boolean {
  const max: { readonly value: number; readonly unit: "bytes" } = operationContracts["runs.question"].policy.limits.questionId
  return typeof id === "string" && id.length <= max.value && /^[A-Za-z0-9_-]+$/u.test(id)
}
