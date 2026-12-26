import { useEffect, useState, type ComponentProps } from "react"
import type { CodevalancheProviderInstanceId } from "@/lib/ai/codevalancheProviderContracts"
import { CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE } from "@/lib/desktop/voice/index.ts"
import type { CodevalancheWorkspaceManifest } from "@/lib/codevalanche/workspace/schemas/manifest"
import type { CodevalancheModelFavoritesPreference } from "@/lib/desktop/settings/index.ts"
import type { CodevalancheStudioChatComposerView } from "../../_components/CodevalancheStudioChatComposerView"
import { pending } from "../../_components/containers/codevalancheStudioUiStateOverrideFixtures"
import type { CodevalancheChatModelOption } from "../../_components/codevalancheStudioModelPickerCatalog"
import { readCodevalancheStudioNativePermissionCatalog } from "../../_components/codevalancheStudioNativePermissionModel"
import type { CodevalancheVoiceModeSurface } from "../../_components/codevalancheVoiceModeContract"
import { CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES } from "../../_components/codevalancheVoiceModePreferences"

type ComposerProps = ComponentProps<typeof CodevalancheStudioChatComposerView>
type IsolatedComposer = NonNullable<ComposerProps["isolatedPreview"]>

export const PREVIEW_WORKSPACE: CodevalancheWorkspaceManifest = {
  id: "vitrina-composer",
  name: "Vitrina",
  slug: "vitrina-composer",
  tenantId: "vitrina",
  ownerId: "vitrina",
  templateId: "general_code_project",
  brief: null,
  fidelityMode: "close",
  intakeCreatedAt: null,
  createdAt: "2026-11-26T12:00:00.000Z",
  updatedAt: "2026-11-26T12:00:00.000Z",
  rootDir: "/vitrina-composer",
  gitInitialized: false,
  latestCommitSha: null,
  projectContextId: null,
}

export const PREVIEW_PERMISSIONS = {
  codex: readCodevalancheStudioNativePermissionCatalog({
    ok: true, harnessId: "codex", providerSupported: true,
    profiles: [":read-only", ":workspace"].map(id => ({ id, description: null, allowed: true })),
  }),
  "claude-code": readCodevalancheStudioNativePermissionCatalog({
    ok: true, harnessId: "claude-code", providerSupported: true,
    profiles: ["manual", "acceptEdits", "plan"].map(id => ({ id, description: null, allowed: true })),
  }),
}

export const PREVIEW_INITIAL_PERMISSIONS: Record<keyof typeof PREVIEW_PERMISSIONS, NonNullable<ComposerProps["input"]["nativePermission"]>> = {
  codex: { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } },
  "claude-code": { contractId: "claude-code", value: "manual", native: { permissionMode: "default" } },
}

export const PREVIEW_FOLLOW_UP: NonNullable<ComposerProps["input"]["followUpCapability"]> = {
  effectiveBehavior: "queue",
  steerSupported: false,
  unsupportedReason: null,
}

export const PREVIEW_INITIAL_ATTACHMENTS = [
  { ...pending("sample-document", "design-notes.txt", "document"), mimeType: "text/plain" },
  pending("sample-image", "layout-review.png", "image"),
]

export const PREVIEW_DEFAULT_MODEL = {
  id: "codex:gpt-6-sol", label: "GPT-6 Sol", provider: "codex", providerStatus: "ready",
  modelChoice: {
    connectionId: "vitrina-codex" as CodevalancheProviderInstanceId,
    driverId: "codex", modelId: "gpt-6-sol", harnessId: "codex",
  },
  harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }],
  reasoningEfforts: ["low", "medium", "high", "xhigh", "ultra", "persistent"], defaultReasoningEffort: "medium",
} satisfies CodevalancheChatModelOption

export const PREVIEW_MODELS: CodevalancheChatModelOption[] = [PREVIEW_DEFAULT_MODEL, {
  id: "anthropic-cli:claude-sonnet-4-6", label: "Claude Sonnet 4.6", provider: "anthropic-cli", providerStatus: "ready",
  modelChoice: {
    connectionId: "vitrina-claude" as CodevalancheProviderInstanceId,
    driverId: "anthropic-cli", modelId: "claude-sonnet-4-6", harnessId: "claude-code",
  },
  harnessAvailability: [{ harnessId: "claude-code", executable: true, reason: null }],
  reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium",
}]

export const PREVIEW_FAVORITES: CodevalancheModelFavoritesPreference = {
  version: 1, items: [{ id: "vitrina-codex", modelId: PREVIEW_DEFAULT_MODEL.id }],
}

export const PREVIEW_CONTEXT: NonNullable<ComposerProps["retainedContextOccupancy"]> = {
  kind: "retained_context", source: "provider_reported", precision: "exact",
  selectedModelId: PREVIEW_DEFAULT_MODEL.id,
  connectionId: PREVIEW_DEFAULT_MODEL.modelChoice.connectionId,
  activeContextTokens: 32_000, effectiveWindowTokens: 128_000,
  autoCompactThresholdTokens: 112_000,
}

type PreviewVoicePhase = "idle" | "starting" | "listening" | "thinking" | "speaking"
const PREVIEW_VOICE_TRANSITIONS = {
  starting: { afterMs: 250, next: "listening" },
  thinking: { afterMs: 1_200, next: "speaking" },
  speaking: { afterMs: 1_500, next: "listening" },
} satisfies Partial<Record<PreviewVoicePhase, { afterMs: number; next: PreviewVoicePhase }>>

export function useComposerPreviewVoice(endRun: () => void) {
  const [phase, setPhase] = useState<PreviewVoicePhase>("idle")
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (phase === "idle" || phase === "listening") return
    const { afterMs, next } = PREVIEW_VOICE_TRANSITIONS[phase]
    const timer = setTimeout(() => {
      if (phase === "thinking") endRun()
      setPhase(next)
    }, afterMs)
    return () => clearTimeout(timer)
  }, [phase, endRun])
  const surface: CodevalancheVoiceModeSurface = {
    active: phase !== "idle" && phase !== "starting", starting: phase === "starting",
    phase: phase === "starting" ? "idle" : phase,
    paused, blocked: null, refusal: null, level: phase === "listening" && !paused ? 0.18 : 0,
    speechAvailability: { kind: "available", voices: [] }, voices: [],
    preferences: CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES,
    toggle: () => { setPaused(false); setPhase("starting") },
    stop: () => { setPhase("idle"); setPaused(false) },
    togglePause: () => setPaused(current => !current),
    readOutputLevel: () => 0.32,
    updatePreferences: () => {},
  }
  return { surface, onSubmit: () => { if (surface.active) setPhase("thinking") } }
}

export function previewPause(duration: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, duration))
}

/** PCM fixture crosses the same silence gate and WAV encoder as the real recorder. */
export const capturePreviewDictation: IsolatedComposer["captureDictation"] = async () => {
  await previewPause(160)
  const frames = Array.from({ length: 48 }, (_, frameIndex) => {
    const speaking = frameIndex >= 12 && frameIndex < 40
    const samples = new Int16Array(320)
    if (speaking) {
      for (let index = 0; index < samples.length; index++) {
        samples[index] = Math.round(7000 * Math.sin(2 * Math.PI * (frameIndex * samples.length + index) / 80))
      }
    }
    return { samples, rms: speaking ? 0.15 : 0, peak: speaking ? 0.21 : 0 }
  })
  return {
    sampleRate: CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
    stop: async () => frames,
    cancel: () => {},
  }
}
