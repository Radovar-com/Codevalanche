import { CodevalancheWorkspaceAgentToolNameSchema } from "./shared.ts"
import { isRecord } from "../../../isRecord.ts"

export function normalizeLegacyAgentLoopHistory(raw: unknown): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.runs)) return raw

  return {
    ...raw,
    runs: raw.runs.map((run) => normalizeLegacyAgentLoopRun(run)),
  }
}

function normalizeLegacyAgentLoopRun(raw: unknown): unknown {
  if (!isRecord(raw)) return raw

  return {
    ...raw,
    plan: normalizeLegacyAgentLoopPlan(raw.plan),
    steps: Array.isArray(raw.steps)
      ? raw.steps.filter((step) => !isUnavailableAgentLoopToolStep(step))
      : raw.steps,
    readiness: normalizeLegacyAgentLoopReadiness(raw.readiness),
  }
}

function normalizeLegacyAgentLoopPlan(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.intent)) return raw

  return {
    ...raw,
    intent: {
      ...raw.intent,
      mode: raw.intent.mode === "repair_quality"
        ? "quality_follow_up"
        : raw.intent.mode,
    },
  }
}

function normalizeLegacyAgentLoopReadiness(raw: unknown): unknown {
  if (!isRecord(raw)) return raw

  return {
    ...raw,
    readyForDeveloperReview: typeof raw.readyForDeveloperReview === "boolean"
      ? raw.readyForDeveloperReview
      : false,
    readyForZipHandoff: typeof raw.readyForZipHandoff === "boolean"
      ? raw.readyForZipHandoff
      : false,
  }
}

function isUnavailableAgentLoopToolStep(raw: unknown) {
  return isRecord(raw) &&
    typeof raw.toolName === "string" &&
    !CodevalancheWorkspaceAgentToolNameSchema.safeParse(raw.toolName).success
}

