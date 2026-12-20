import type { CodevalancheAgentToolCallProjection } from "./codevalancheAgentPlatformKernel.ts"

export type CodevalancheAgentExternalAgentCapabilityManifest = {
  format: "codevalanche.external_agent.capability_manifest.v1"
  providerId: string
  modelId: string | null
  selectedModelId?: string | null
  executedModelId?: string | null
  reasoningEffort?: string | null
  reasoningEffortEvidence?: "cli_argument" | "provider_event" | null
}

function readExternalAgentExecutionIdentity(
  toolCall: CodevalancheAgentToolCallProjection | null | undefined,
): {
  selectedModelId: string | null
  executedModelId: string | null
  reasoningEffort: string | null
  reasoningEffortEvidence: string | null
} | null {
  if (!toolCall?.output || typeof toolCall.output !== "object" || Array.isArray(toolCall.output)) return null
  const manifest = (toolCall.output as Record<string, unknown>).capabilityManifest
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null
  const record = manifest as Record<string, unknown>
  const read = (field: string) => typeof record[field] === "string" && String(record[field]).trim()
    ? String(record[field]).trim()
    : null
  // `modelId` is the run's own requested identity on every provider that does not report an
  // observed one, so it can stand in for the selection but never for execution. Promoting it into
  // the executed slot turned the request into its own proof and made the claim read "verified"
  // for an identity the note in the same object said the provider never reported.
  const selectedModelId = read("selectedModelId") || read("modelId")
  const executedModelId = read("executedModelId")
  if (!selectedModelId && !executedModelId) return null
  return {
    selectedModelId,
    executedModelId,
    reasoningEffort: read("reasoningEffort"),
    reasoningEffortEvidence: read("reasoningEffortEvidence"),
  }
}

export function buildExternalAgentModelIdentityProofClaim(
  toolCall: CodevalancheAgentToolCallProjection | null | undefined,
  redact: (value: string) => string,
) {
  const identity = readExternalAgentExecutionIdentity(toolCall)
  if (!identity) return null
  return {
    id: "external_agent_model_identity" as const,
    claim: "Selected and executed external-agent model identity were recorded separately.",
    status: identity.executedModelId ? "verified" as const : "unknown" as const,
    evidenceRefs: [
      `selected:${redact(identity.selectedModelId || "unknown")}`,
      `executed:${redact(identity.executedModelId || "unknown")}`,
    ],
    // The missing-execution statement is unconditional, so the note can never read as effort
    // detail on a claim whose evidence says the executed identity is unknown.
    note: redact([
      identity.executedModelId ? null : "Executed model identity was not reported by the provider.",
      identity.reasoningEffort ? `effort:${identity.reasoningEffort}` : null,
      identity.reasoningEffortEvidence ? `effort evidence:${identity.reasoningEffortEvidence}` : null,
    ].filter(Boolean).join(" | ")),
  }
}
