import {
  classifyCodevalancheModelSelection,
  readCodevalancheModelSelectionDriverId,
  type CodevalancheModelSelection,
} from "../ai/codevalancheProviderContracts.ts"
import { assertClaudeCliSelectedModelId } from "../desktop/claudeCliInvocationIdentity.ts"
import { readCodevalancheAgentDefaultRunSelection, type CodevalancheAgentExactRunModelChoice } from "./codevalancheAgentRunSelection.ts"

import type {
  CodevalancheAgentEngineCostPosture,
  CodevalancheAgentEngineKind,
  CodevalancheAgentEnginePrivacyPosture,
  CodevalancheAgentReasoningEffort,
  CodevalancheAgentRunStartedPayload,
} from "./codevalancheAgentPlatformKernel.ts"

const CODEVALANCHE_AGENT_LOCAL_ENGINE_PROVIDER_IDS = new Set([
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
])

const CODEVALANCHE_AGENT_REMOTE_ENGINE_PROVIDER_IDS = new Set([
  "anthropic",
  "anthropic-cli",
  "codex",
  "gemini",
  "openai",
])

export function buildCodevalancheAgentRunEngineMetadata(input: {
  selectedModelId?: string | null
  reasoningEffort?: CodevalancheAgentReasoningEffort | null
  source?: NonNullable<CodevalancheAgentRunStartedPayload["engine"]>["source"]
  modelChoice?: NonNullable<CodevalancheAgentRunStartedPayload["engine"]>["modelChoice"] | null
}): CodevalancheAgentRunStartedPayload["engine"] | undefined {
  const nativeDefault = readCodevalancheAgentDefaultRunSelection(input)
  if (nativeDefault) {
    const engineKind = classifyCodevalancheAgentEngineKind(null, nativeDefault.driverId)
    return {
      source: input.source || "unknown",
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      providerId: nativeDefault.driverId,
      engineKind,
      costPosture: classifyCodevalancheAgentEngineCostPosture(engineKind),
      privacyPosture: classifyCodevalancheAgentEnginePrivacyPosture(engineKind),
      modelChoice: nativeDefault,
    }
  }
  assertClaudeCliSelectedModelId(input.selectedModelId)
  const selectedModelId = input.selectedModelId?.trim()
  if (!selectedModelId) return undefined

  const source = input.source || "unknown"
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  const providerId = readCodevalancheAgentModelProviderId(selection)
  const engineKind = classifyCodevalancheAgentEngineKind(selection, providerId)

  return {
    selectedModelId,
    source,
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    providerId,
    engineKind,
    costPosture: classifyCodevalancheAgentEngineCostPosture(engineKind),
    privacyPosture: classifyCodevalancheAgentEnginePrivacyPosture(engineKind),
    // The exact binding travels with the run record so the account/harness a
    // turn executed with is a durable, per-run fact — the copy is immutable
    // from here on (owner decision 2026-08-17).
    ...(input.modelChoice ? { modelChoice: structuredClone(input.modelChoice as CodevalancheAgentExactRunModelChoice) } : {}),
  }
}

/**
 * The driver this run's model names, reported for telemetry only.
 *
 * Migrated onto the shared classifier. The previous reading split on ":" and
 * returned the whole string when there was no colon, so a bare `gpt-5.4` was
 * reported as `providerId: "gpt-5.4"` — a provider id that names nothing and
 * that no other surface would recognise. An id that does not name a driver now
 * reports "unknown", which is already the value this surface used for an
 * unrecognised prefix and for an empty id.
 *
 * "auto" is not a driver, but the engine kind below distinguishes a routed run
 * from an unclassifiable one, so the sentinel keeps its own reported value.
 */
function readCodevalancheAgentModelProviderId(selection: CodevalancheModelSelection): string {
  if (selection.kind === "auto") return "auto"
  return readCodevalancheModelSelectionDriverId(selection) ?? "unknown"
}

/**
 * Which posture the run has. The membership sets stay here rather than moving
 * into the classifier: "which drivers this loop treats as local" is this
 * surface's own decision, not part of naming a model.
 */
function classifyCodevalancheAgentEngineKind(
  selection: CodevalancheModelSelection | null,
  providerId: string,
): CodevalancheAgentEngineKind {
  if (selection?.kind === "auto") return "auto"
  if (CODEVALANCHE_AGENT_LOCAL_ENGINE_PROVIDER_IDS.has(providerId)) return "local"
  if (CODEVALANCHE_AGENT_REMOTE_ENGINE_PROVIDER_IDS.has(providerId)) return "remote"
  return "unknown"
}

function classifyCodevalancheAgentEngineCostPosture(
  engineKind: CodevalancheAgentEngineKind,
): CodevalancheAgentEngineCostPosture {
  if (engineKind === "auto") return "routed"
  if (engineKind === "local") return "local_runtime"
  if (engineKind === "remote") return "provider_billing"
  return "unknown"
}

function classifyCodevalancheAgentEnginePrivacyPosture(
  engineKind: CodevalancheAgentEngineKind,
): CodevalancheAgentEnginePrivacyPosture {
  if (engineKind === "auto") return "routed"
  if (engineKind === "local") return "local_private"
  if (engineKind === "remote") return "remote_api"
  return "unknown"
}
