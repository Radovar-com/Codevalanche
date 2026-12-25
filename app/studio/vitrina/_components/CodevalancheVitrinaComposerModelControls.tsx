"use client"

import { useRef, useState } from "react"
import { resolveCodevalancheComposerFastModeAvailability } from "@/lib/ai/codevalancheComposerFastModeCapability"
import { useCodevalancheTextDirection } from "@/lib/localization/codevalancheLocalizationRuntime"
import { ContextWindowMeter } from "../../_components/ContextWindowMeter"
import { CodevalancheStudioEffortPicker } from "../../_components/CodevalancheStudioEffortPicker"
import { CodevalancheStudioModelPicker, getChatModelTriggerShortLabel } from "../../_components/CodevalancheStudioModelPicker"
import { getChatModelAvailableIntelligence, getChatModelIntelligenceLabel, toCodevalancheChatModelPolicyOption } from "../../_components/codevalancheChatModelPolicy"
import type { CodevalancheChatModelOption } from "../../_components/codevalancheStudioModelPickerCatalog"
import { resolveCodevalancheStudioModelPickerAnchor, type CodevalancheStudioModelPickerAnchor } from "../../_components/codevalancheStudioModelPickerGeometry"
import { planCodevalancheModelFavoriteToggle } from "../../_components/useCodevalancheModelFavoritesToggle"
import { PREVIEW_CONTEXT, PREVIEW_DEFAULT_MODEL, PREVIEW_FAVORITES, PREVIEW_MODELS } from "./codevalancheComposerGalleryFixtures"

const PREVIEW_SPEEDS = {
  parameterName: "serviceTierForTurn",
  parameterValue: "priority",
  tiers: [
    { value: "priority", name: "Fast", description: "2x speed, increased usage" },
    { value: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
  ],
}

export function CodevalancheVitrinaComposerModelControls({ model, select, onOpenChange, isRunning }: {
  model: CodevalancheChatModelOption
  select: (model: CodevalancheChatModelOption) => void
  onOpenChange: (open: boolean) => void
  isRunning: boolean
}) {
  const direction = useCodevalancheTextDirection()
  const picker = useRef<HTMLDivElement | null>(null)
  const [anchor, setAnchor] = useState<CodevalancheStudioModelPickerAnchor | null>(null)
  const [view, setView] = useState<"root" | "models">("root")
  const [favorites, setFavorites] = useState(PREVIEW_FAVORITES)
  const [effort, setEffort] = useState<string | null>(PREVIEW_DEFAULT_MODEL.defaultReasoningEffort)
  const [speed, setSpeed] = useState<string | null>(null)
  const nextFavorite = useRef(0)
  const policy = toCodevalancheChatModelPolicyOption(model)
  const levels = getChatModelAvailableIntelligence(policy)
  const fastMode = resolveCodevalancheComposerFastModeAvailability({
    providerId: model.modelChoice?.driverId,
    accountRef: model.modelChoice?.connectionId,
    modelId: model.modelChoice?.modelId,
    harnessId: model.modelChoice?.harnessId,
    nativeFastMode: model.id === PREVIEW_DEFAULT_MODEL.id ? PREVIEW_SPEEDS : null,
    nativeParameterWriter: true,
    harnessVerified: true,
  })

  function selectModel(id: string, level?: string) {
    const next = PREVIEW_MODELS.find(option => option.id === id)
    if (!next) return
    select(next)
    setEffort(level ?? next.defaultReasoningEffort ?? null)
    if (next.id !== model.id) setSpeed(null)
  }

  return (
    <div className="flex min-w-0 items-center justify-end gap-2">
      <CodevalancheStudioModelPicker
        anchor={anchor}
        side="top"
        availableIntelligenceSet={new Set(levels)}
        containerRef={picker}
        disabled={false}
        fallbackNote=""
        onOpenChange={update => {
          const open = typeof update === "function" ? update(anchor !== null) : update
          const trigger = picker.current?.querySelector("button")
          setAnchor(open && trigger ? resolveCodevalancheStudioModelPickerAnchor({
            trigger: trigger.getBoundingClientRect(),
            viewport: { width: window.innerWidth, height: window.innerHeight },
            direction,
            side: "top",
          }) : null)
          onOpenChange(open)
        }}
        onSelectIntelligence={setEffort}
        onSelectModelIntelligence={selectModel}
        onSelectModelId={selectModel}
        onViewChange={setView}
        open={anchor !== null}
        orderedModelOptions={PREVIEW_MODELS}
        modelFavorites={favorites}
        favoriteOriginalModelOptions={PREVIEW_MODELS}
        onToggleFavorite={async request => {
          const plan = planCodevalancheModelFavoriteToggle(favorites, request, `vitrina-favorite-${++nextFavorite.current}`)
          setFavorites(plan.next)
          return plan.result
        }}
        selectedIntelligence={effort}
        selectedIntelligenceLabel={effort ? getChatModelIntelligenceLabel(policy, effort) : ""}
        selectedModel={model}
        selectedModelId={model.id}
        selectedModelShortLabel={model.label}
        selectedModelTriggerShortLabel={getChatModelTriggerShortLabel(model.label)}
        status="live"
        triggerLabel={model.label}
        triggerTitle={model.label}
        view={view}
      />
      <CodevalancheStudioEffortPicker
        side="top" model={policy} levels={levels} selected={effort} onSelect={setEffort}
        fastMode={fastMode} fastModeEnabled={speed !== null} fastModeValue={speed}
        onFastModeChange={(enabled, value) => setSpeed(enabled ? value ?? PREVIEW_SPEEDS.parameterValue : null)}
      />
      <ContextWindowMeter
        selectedModelId={model.id} selectedModelChoice={model.modelChoice}
        contextOccupancy={PREVIEW_CONTEXT} telemetryStatus={isRunning ? "live" : "completed"}
      />
    </div>
  )
}
