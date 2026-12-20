import fs from "node:fs/promises"

import { pausedAgentRunLedger } from "./pausedAgentRunLedger.ts"
import { listPausedAgentRuns } from "./pausedAgentRunRepository.ts"
import {
  PausedRunSchema,
  type PausedRun,
  type PausedRunControlPlaneReadWarning,
} from "./pausedAgentRunSchema.ts"
import { isRecord } from "../../../isRecord.ts"

/**
 * A control-plane list must not lose every healthy clarification because one
 * terminal tombstone is malformed. Normal ledger consumers remain strict;
 * this read-only projection tolerates only malformed terminal records and
 * reports that they require offline recovery.
 */
export async function listPausedAgentRunsForControlPlane(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<{
  pausedRuns: PausedRun[]
  warnings: PausedRunControlPlaneReadWarning[]
}> {
  try {
    return validateControlPlanePausedRuns(
      await listPausedAgentRuns(input),
      input.workspaceId,
    )
  } catch (strictReadError) {
    const recovered = await recoverControlPlanePausedRuns(input)
    if (recovered) return recovered
    throw strictReadError
  }
}

function validateControlPlanePausedRuns(
  pausedRuns: PausedRun[],
  workspaceId: string,
): {
  pausedRuns: PausedRun[]
  warnings: PausedRunControlPlaneReadWarning[]
} {
  const valid: PausedRun[] = []
  const warnings: PausedRunControlPlaneReadWarning[] = []
  for (const pausedRun of pausedRuns) {
    if (
      pausedRun.workspaceId !== workspaceId ||
      pausedRun.request.workspaceId !== workspaceId
    ) {
      warnings.push({
        code: "entry_workspace_mismatch",
        pausedRunId: pausedRun.id,
      })
      continue
    }
    valid.push(pausedRun)
  }
  return { pausedRuns: valid, warnings }
}

async function recoverControlPlanePausedRuns(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<{
  pausedRuns: PausedRun[]
  warnings: PausedRunControlPlaneReadWarning[]
} | null> {
  try {
    const source = await fs.readFile(/*turbopackIgnore: true*/ pausedAgentRunLedger.resolvePath(input.workspaceRoot), "utf8")
    const document: unknown = JSON.parse(source)
    if (
      !isRecord(document) ||
      document.workspaceId !== input.workspaceId ||
      !Array.isArray(document.pausedRuns)
    ) return null

    const parsedRuns: PausedRun[] = []
    const warnings: PausedRunControlPlaneReadWarning[] = []
    for (const candidate of document.pausedRuns) {
      const parsed = PausedRunSchema.safeParse(candidate)
      if (parsed.success) {
        parsedRuns.push(parsed.data)
        continue
      }
      if (!isRawTerminalPausedRun(candidate)) return null
      const pausedRunId = readControlPlaneWarningPausedRunId(candidate)
      warnings.push({
        code: "invalid_terminal_record",
        ...(pausedRunId ? { pausedRunId } : {}),
      })
    }

    const validated = validateControlPlanePausedRuns(parsedRuns, input.workspaceId)
    return {
      pausedRuns: validated.pausedRuns,
      warnings: [...warnings, ...validated.warnings],
    }
  } catch {
    return null
  }
}

function isRawTerminalPausedRun(value: unknown) {
  return isRecord(value) &&
    isRecord(value.resumeLifecycle) &&
    (value.resumeLifecycle.state === "cancelled" || value.resumeLifecycle.state === "completed")
}

function readControlPlaneWarningPausedRunId(value: unknown) {
  if (!isRecord(value) || typeof value.id !== "string") return null
  const id = value.id.trim()
  return id && id.length <= 256 ? id : null
}

