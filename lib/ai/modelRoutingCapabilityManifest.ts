/**
 * Static capability facts used by the pure model-routing engine.
 *
 * Runtime readiness belongs to the ratified model pool and health inputs, not
 * this manifest. Keeping the catalog separate makes that boundary explicit:
 * catalog presence alone never means a model is enabled or executable.
 *
 * #52 (owner, 11 Oct 2026): for a context window this list is the LAST resort.
 * The handoff asks `resolveCodevalancheModelWindow` (lib/agent), which takes the
 * harness's own number first (live, learned from an earlier turn, or the
 * harness's own catalog) and reads a row here only when the harness has never
 * said. A row changes only on evidence of the native value; a model with no
 * evidence gets no invented row.
 */

type ModelPrivacyClass = "local" | "cloud"

export type ModelCapabilityManifestEntry = {
  /** Normalized "provider:model" id. */
  readonly modelId: string
  // Hard gates — eliminatory. A model failing a required gate can never be
  // primary for that task shape, regardless of policy.
  readonly toolLoopReliable: boolean
  readonly supportsCodeEdit: boolean
  readonly supportsAttachments: boolean
  readonly contextWindowTokens: number
  /** Provider-enforced output ceiling when the model publishes one. */
  readonly maxOutputTokens?: number
  readonly privacyClass: ModelPrivacyClass
  // Soft scores — preference ranking inputs, 1 (low) to 5 (high).
  // costTier: 1 = cheapest. qualityTier/speedTier: 5 = best/fastest.
  readonly costTier: 1 | 2 | 3 | 4 | 5
  readonly qualityTier: 1 | 2 | 3 | 4 | 5
  readonly speedTier: 1 | 2 | 3 | 4 | 5
}

export const CODEVALANCHE_MODEL_CAPABILITY_MANIFEST: readonly ModelCapabilityManifestEntry[] = [
  {
    modelId: "gemini:gemini-2.5-flash-lite",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 1_000_000,
    privacyClass: "cloud",
    costTier: 1,
    qualityTier: 2,
    speedTier: 5,
  },
  {
    modelId: "gemini:gemini-2.5-flash",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 1_000_000,
    privacyClass: "cloud",
    costTier: 2,
    qualityTier: 3,
    speedTier: 4,
  },
  {
    modelId: "gemini:gemini-3.5-flash",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 1_000_000,
    privacyClass: "cloud",
    costTier: 2,
    qualityTier: 4,
    speedTier: 4,
  },
  {
    modelId: "gemini:gemini-3.1-pro",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 1_000_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "openai:gpt-4o-mini",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 128_000,
    privacyClass: "cloud",
    costTier: 1,
    qualityTier: 2,
    speedTier: 4,
  },
  {
    modelId: "openai:gpt-5-mini",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 400_000,
    privacyClass: "cloud",
    costTier: 2,
    qualityTier: 4,
    speedTier: 3,
  },
  {
    modelId: "openai:gpt-5.4",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 400_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "openai:gpt-5.5",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: true,
    contextWindowTokens: 400_000,
    privacyClass: "cloud",
    costTier: 5,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "claude:claude-fable-5-2",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 3,
  },
  {
    modelId: "claude:claude-fable-5-1",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 3,
  },
  // The current Claude generation (Anthropic model table, cached 2026-10-06):
  // 1M context, 128K output. Without these rows a fresh Claude session had no
  // known window, so a model-switch handoff fell back to a 16K estimate (#52).
  {
    modelId: "claude:claude-opus-5-6",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 128_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "claude:claude-opus-5-5",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 128_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "claude:claude-sonnet-5-6",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 128_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 3,
  },
  {
    modelId: "claude:claude-sonnet-5-5",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 128_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 3,
  },
  {
    modelId: "claude:claude-haiku-5-5",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 128_000,
    privacyClass: "cloud",
    costTier: 1,
    qualityTier: 4,
    speedTier: 5,
  },
  {
    modelId: "claude:claude-opus-5",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 5,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "claude:claude-opus-4-8",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 5,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "claude:claude-opus-4-7",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 5,
    qualityTier: 5,
    speedTier: 2,
  },
  {
    modelId: "claude:claude-fable-5",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 3,
  },
  {
    // #52: what Claude Code 2.1.287 itself reported for this model
    // (`modelUsage["claude-sonnet-5"]`, tests/_fixtures/claude-2.1.287-real-frames).
    modelId: "claude:claude-sonnet-5",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 64_000,
    privacyClass: "cloud",
    costTier: 4,
    qualityTier: 5,
    speedTier: 3,
  },
  {
    modelId: "claude:claude-haiku-4-5-20251001",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 1,
    qualityTier: 3,
    speedTier: 5,
  },
  {
    modelId: "anthropic:claude-3-5-haiku-latest",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    // The current Anthropic transport summarizes multipart input rather than
    // sending native attachments, so attachment routing remains fail-closed.
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    privacyClass: "cloud",
    costTier: 2,
    qualityTier: 3,
    speedTier: 4,
  },
  {
    modelId: "zai:glm-5.2",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    privacyClass: "cloud",
    costTier: 2,
    qualityTier: 4,
    speedTier: 3,
  },
  {
    modelId: "zai:glm-5-turbo",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    maxOutputTokens: 131_072,
    privacyClass: "cloud",
    costTier: 2,
    qualityTier: 4,
    speedTier: 3,
  },
  {
    modelId: "zai-plan:glm-5.2",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 64_000,
    privacyClass: "cloud",
    costTier: 1,
    qualityTier: 4,
    speedTier: 3,
  },
  {
    modelId: "zai-plan:glm-5-turbo",
    toolLoopReliable: true,
    supportsCodeEdit: true,
    supportsAttachments: false,
    contextWindowTokens: 200_000,
    maxOutputTokens: 64_000,
    privacyClass: "cloud",
    costTier: 1,
    qualityTier: 4,
    speedTier: 3,
  },
] as const
