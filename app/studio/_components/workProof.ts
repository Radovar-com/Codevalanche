import type { CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunSteps"
import type { TurnProof } from "./agentTurnJournalClient.ts"

export function checkVersion(now: CodevalancheAgentRunStepsSnapshot, proof: TurnProof, position: number, started: number) {
  if (proof.current == null) return "unconfirmed"
  const later = now.steps.slice(position + 1)
  if (!proof.current || later.some(step => step.kind === "file_edit")
    || (proof.modifiedMs !== null && proof.modifiedMs >= started)) return "changed"
  if (proof.modifiedMs === null || proof.removed.length || proof.disabled.length || proof.omitted
    || proof.details?.some(item => item.kind !== "moved")
    || !(started >= proof.createdAtMs && started <= proof.updatedAtMs)
    || later.some(step => ["command","tool","subagent","computer_use"].includes(step.kind))) return "unconfirmed"
  return "current"
}
