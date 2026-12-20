import type { CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../ai/codevalancheProviderContracts.ts"

export function readEngineDetail(payload: Record<string, unknown> | null): string | null {
  const engine = payload?.engine as {
    modelChoice?: unknown
    selectedModelId?: unknown
    source?: unknown
    engineKind?: unknown
    costPosture?: unknown
    privacyPosture?: unknown
    reasoningEffort?: unknown
  } | undefined
  if (isCodevalancheAgentDefaultRunChoice(engine?.modelChoice)) return "Automatic"
  const selectedModelId = typeof engine?.selectedModelId === "string" ? engine.selectedModelId.trim() : ""
  const source = typeof engine?.source === "string" ? engine.source.trim() : ""
  if (!selectedModelId) return null
  const posture = formatCodevalancheAgentEnginePostureDetail({
    selectedModelId,
    source: source as NonNullable<CodevalancheAgentRunState["engine"]>["source"],
    engineKind: typeof engine?.engineKind === "string" ? engine.engineKind as NonNullable<CodevalancheAgentRunState["engine"]>["engineKind"] : undefined,
    costPosture: typeof engine?.costPosture === "string" ? engine.costPosture as NonNullable<CodevalancheAgentRunState["engine"]>["costPosture"] : undefined,
    privacyPosture: typeof engine?.privacyPosture === "string" ? engine.privacyPosture as NonNullable<CodevalancheAgentRunState["engine"]>["privacyPosture"] : undefined,
    reasoningEffort: typeof engine?.reasoningEffort === "string" ? engine.reasoningEffort as NonNullable<CodevalancheAgentRunState["engine"]>["reasoningEffort"] : undefined,
  })
  return posture ? `${selectedModelId} (${posture})` : source ? `${selectedModelId} (${source})` : selectedModelId
}

export function readEngineLabelFromState(state: CodevalancheAgentRunState): string | null {
  if (isCodevalancheAgentDefaultRunChoice(state.engine?.modelChoice)) return "Automatic"
  const selectedModelId = state.engine?.selectedModelId?.trim() || ""
  if (!selectedModelId) return null
  const posture = formatCodevalancheAgentEnginePostureDetail(state.engine)
  return posture ? `${selectedModelId} (${posture})` : selectedModelId
}

export function formatCodevalancheAgentEnginePostureDetail(
  engine: CodevalancheAgentRunState["engine"] | null | undefined,
): string | null {
  if (!engine) return null
  return [
    engine.source,
    engine.reasoningEffort ? `effort:${engine.reasoningEffort}` : null,
    formatCodevalancheAgentEngineKindLabel(engine.engineKind),
    formatCodevalancheAgentEngineCostPostureLabel(engine.costPosture),
    formatCodevalancheAgentEnginePrivacyPostureLabel(engine.privacyPosture),
  ].filter(Boolean).join(" | ") || null
}

function formatCodevalancheAgentEngineKindLabel(
  kind: NonNullable<CodevalancheAgentRunState["engine"]>["engineKind"] | undefined,
): string | null {
  if (!kind) return null
  if (kind === "auto") return "auto route"
  return kind
}

function formatCodevalancheAgentEngineCostPostureLabel(
  posture: NonNullable<CodevalancheAgentRunState["engine"]>["costPosture"] | undefined,
): string | null {
  if (!posture) return null
  if (posture === "provider_billing") return "provider billing"
  if (posture === "local_runtime") return "local runtime"
  return posture
}

function formatCodevalancheAgentEnginePrivacyPostureLabel(
  posture: NonNullable<CodevalancheAgentRunState["engine"]>["privacyPosture"] | undefined,
): string | null {
  if (!posture) return null
  if (posture === "local_private") return "local private"
  if (posture === "remote_api") return "remote API"
  return posture
}
