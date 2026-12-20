import { normalizeCodevalancheConversationHandoffDelivery } from "./codevalancheConversationHandoffDelivery.ts"
import { isRecord } from "../isRecord.ts"
import type { CodevalancheAgentWorkerBoundaryVerdict } from "./codevalancheAgentWorkerBoundaryTypes.ts"
export type { CodevalancheAgentWorkerBoundaryVerdict }


type SanitizeResult = {
  value: unknown
  strippedFields: string[]
}

const TOP_LEVEL_EXTERNAL_AGENT_OUTPUT_KEYS = new Set([
  "worktreePath",
  "exitCode",
  "diffArtifact",
  "evidenceCount",
  "providerSession",
  "assistantMessage",
  "capabilityManifest",
  "codex",
  "sandbox",
  "workspaceMutationAudit",
  // The provider's retained-context report for the meter. It was declared on
  // the run output type but never admitted here, so every Claude run reported
  // it and the boundary stripped it: the context window read "no measurement
  // yet" forever while Codex (which reports through `codex`) worked.
  "contextOccupancy",
  "conversationHandoffDelivery",
  // The SAME failure, twice more, found on the product server 2026-09-14 with
  // the boundary's own verdict as the evidence (`strippedFields: ["undoPreimage"]`
  // on four real Sonnet 5 turns).
  //
  // `undoPreimage` carries the pre-turn bytes of the paths the turn changed —
  // the input the undo history needs so the changed-files card's Undo has a
  // typed operation to invert (H44). Stripped, it never reached the recorder
  // and the plan answered `mode: "none"` however correct the provider was.
  //
  // `workspaceWriteSafety` is what the Codex-family guard observed around the
  // turn: the files it CREATED, the ones it EMPTIED, whether it committed. It
  // is declared on the run output type and read by `_runtimeTranscript.ts` to
  // build the changed-files list, so this list is the reason that reader has
  // been looking at an always-undefined field.
  //
  // Neither is authoritative: both are descriptions of what already happened
  // on disk, and the forbidden-field pattern below still refuses a worker that
  // tries to declare success, approval or budget anywhere inside them.
  "undoPreimage",
  "workspaceWriteSafety",
])

const FORBIDDEN_WORKER_FIELD_PATTERN = /^(?:success|verified|applied|approval.*|memory.*|rollback.*|budget.*)$/i

export function sanitizeCodevalancheAgentWorkerOutput(raw: unknown): {
  output: unknown
  verdict: CodevalancheAgentWorkerBoundaryVerdict
} {
  const result = sanitizeWorkerValue(raw, [], TOP_LEVEL_EXTERNAL_AGENT_OUTPUT_KEYS)
  const strippedFields = uniqueSorted(result.strippedFields)
  return {
    output: result.value,
    verdict: {
      clean: strippedFields.length === 0,
      strippedFields,
    },
  }
}

function sanitizeWorkerValue(
  value: unknown,
  path: string[],
  allowedObjectKeys: Set<string> | null,
): SanitizeResult {
  if (Array.isArray(value)) {
    const strippedFields: string[] = []
    const next = value.map((item, index) => {
      const child = sanitizeWorkerValue(item, [...path, String(index)], null)
      strippedFields.push(...child.strippedFields)
      return child.value
    })
    return { value: strippedFields.length > 0 ? next : value, strippedFields }
  }

  if (!isRecord(value)) return { value, strippedFields: [] }

  const strippedFields: string[] = []
  const next: Record<string, unknown> = {}
  let changed = false

  for (const [key, childValue] of Object.entries(value)) {
    const childPath = [...path, key]
    if (allowedObjectKeys && key === "conversationHandoffDelivery" && !normalizeCodevalancheConversationHandoffDelivery(childValue)) {
      strippedFields.push(formatWorkerBoundaryPath(childPath))
      changed = true
      continue
    }
    if (allowedObjectKeys && !allowedObjectKeys.has(key)) {
      strippedFields.push(formatWorkerBoundaryPath(childPath))
      changed = true
      continue
    }
    if (FORBIDDEN_WORKER_FIELD_PATTERN.test(key)) {
      strippedFields.push(formatWorkerBoundaryPath(childPath))
      changed = true
      continue
    }

    const child = sanitizeWorkerValue(childValue, childPath, null)
    strippedFields.push(...child.strippedFields)
    next[key] = child.value
    if (child.value !== childValue) changed = true
  }

  return { value: changed ? next : value, strippedFields }
}

function formatWorkerBoundaryPath(path: readonly string[]) {
  return path.join(".")
}

function uniqueSorted(values: readonly string[]) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right))
}

