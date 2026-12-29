"use client"

import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { CodevalancheStudioError } from "../codevalancheStudioErrors.ts"
import { findCodevalancheHarness } from "../../../../lib/ai/codevalancheHarnessRegistry.ts"
import { isCodevalancheDesktopLocalAiProvider } from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import type { CodevalancheOnboardingModelPathId } from "../../../../lib/desktop/onboarding/codevalancheOnboardingModelPath.ts"
import type { CodevalancheChatModelsResponse } from "../codevalancheStudioChatModelsResponse.ts"
import { applyCodevalancheStudioModelAccountSelections, listCodevalancheStudioModelAccountChoices, type CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import { resolveCodevalancheStudioModelSelection } from "../codevalancheStudioResolvedModelSelection.ts"
import type { CodevalancheStudioFirstRunModelBinding } from "../codevalancheStudioComposerFirstRun.ts"
import { fetchCodevalancheDesktopModels } from "../../../../lib/desktop/codevalancheDesktopModelPickerClient.ts"

export type CodevalancheOnboardingFirstTaskChoice = {
  readonly key: string
  readonly label: string
  readonly binding: CodevalancheStudioFirstRunModelBinding
}

/** Filter the existing composer catalog; never derive a second readiness verdict. */
export function listCodevalancheOnboardingFirstTaskChoices(
  response: Pick<CodevalancheChatModelsResponse, "models" | "connections" | "catalogGeneration">,
  pathId: CodevalancheOnboardingModelPathId | null,
  apiKeyProviderId: string,
): CodevalancheOnboardingFirstTaskChoice[] {
  if (!pathId) return []
  const choices: CodevalancheOnboardingFirstTaskChoice[] = []
  for (const option of response.models) {
    const driver = option.modelChoice?.driverId
    const matches = driver && (pathId === "local" ? isCodevalancheDesktopLocalAiProvider(driver)
      : driver === (pathId === "api_key" ? apiKeyProviderId : pathId === "claude" ? "anthropic-cli" : pathId === "kimi" ? "moonshot" : pathId === "zcode" ? "zai-plan" : pathId))
    if (!driver || !matches || option.storedOnly || option.isStaticPlaceholder) continue
    const accounts = listCodevalancheStudioModelAccountChoices(option)
    const variants: { option: CodevalancheChatModelOption; account: string | null }[] = accounts.length
      ? accounts.map((account) => ({ option: applyCodevalancheStudioModelAccountSelections([option], { [driver]: account.connectionId })[0], account: account.label }))
      : [{ option, account: option.connections?.find((account) => account.connectionId === option.modelChoice?.connectionId)?.alias ?? null }]
    for (const variant of variants) {
      const resolved = resolveCodevalancheStudioModelSelection({ requestedModelId: variant.option.id, options: [variant.option], connections: response.connections })
      const modelChoice = resolved.option?.modelChoice
      if (!resolved.runnable || !modelChoice || !resolved.harnessId) continue
      const binding = { modelId: option.id, modelChoice, ...(response.catalogGeneration ? { catalogGeneration: response.catalogGeneration } : {}) }
      const key = JSON.stringify([option.id, modelChoice.driverId, modelChoice.connectionId, modelChoice.harnessId, modelChoice.harnessConnectionId ?? null])
      if (choices.some((choice) => choice.key === key)) continue
      choices.push({ key, binding, label: [option.label, findCodevalancheHarness(resolved.harnessId)?.label ?? resolved.harnessId, variant.account].filter(Boolean).join(" · ") })
    }
  }
  return choices
}

/**
 * The choice the picker opens on: the app's default model when this path offers
 * it, otherwise the first one, each with the account it is already set to. The
 * walk has just said which AI the first task starts with, so an empty picker
 * and a Start button that does nothing would contradict it.
 */
function preselectCodevalancheOnboardingFirstTaskChoice(
  models: CodevalancheChatModelsResponse["models"],
  choices: readonly CodevalancheOnboardingFirstTaskChoice[],
): string {
  const modelId = choices.find((choice) => models.some((option) => option.id === choice.binding.modelId && option.isDefault))?.binding.modelId
    ?? choices[0]?.binding.modelId
  const accountId = models.find((option) => option.id === modelId)?.modelChoice?.connectionId
  const offered = choices.filter((choice) => choice.binding.modelId === modelId)
  return (offered.find((choice) => choice.binding.modelChoice.connectionId === accountId) ?? offered[0])?.key ?? ""
}

export function useCodevalancheOnboardingFirstTaskBinding(input: {
  active: boolean
  pathId: CodevalancheOnboardingModelPathId | null
  apiKeyProviderId: string
}) {
  const scope = JSON.stringify([input.pathId, input.apiKeyProviderId])
  const [revision, setRevision] = useState(0)
  const [value, setValue] = useState<{ scope: string; choices: CodevalancheOnboardingFirstTaskChoice[]; selected: string; loading: boolean; error: boolean }>({ scope: "", choices: [], selected: "", loading: true, error: false })
  useEffect(() => {
    if (!input.active) return
    const controller = new AbortController()
    let active = true
    setValue((previous) => ({ scope, choices: [], selected: previous.scope === scope ? previous.selected : "", loading: true, error: false }))
    void (async () => {
      try {
        const result = await fetchCodevalancheDesktopModels((url, init) => codevalancheRouteFetch(url, { ...init, credentials: "same-origin", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) }))
        if (result.error || !result.response.catalogGeneration) throw new CodevalancheStudioError("models_unavailable")
        const body = result.response
        const choices = listCodevalancheOnboardingFirstTaskChoices(body, input.pathId, input.apiKeyProviderId)
        if (active) setValue((previous) => ({ scope, choices, selected: choices.some((choice) => choice.key === previous.selected) ? previous.selected : preselectCodevalancheOnboardingFirstTaskChoice(body.models, choices), loading: false, error: false }))
      } catch {
        if (active) setValue((previous) => ({ ...previous, scope, choices: [], loading: false, error: true }))
      }
    })()
    return () => { active = false; controller.abort() }
  }, [input.active, input.pathId, input.apiKeyProviderId, scope, revision])
  const current = value.scope === scope ? value : { choices: [], selected: "", loading: true, error: false }
  return {
    ...current,
    binding: current.choices.find((choice) => choice.key === current.selected)?.binding ?? null,
    select: (selected: string) => setValue((previous) => ({ ...previous, selected })),
    retry: () => setRevision((previous) => previous + 1),
  }
}

/** One handover of the first task at a time. Moving on or choosing another model cancels it. */
export function useCodevalancheOnboardingFirstTaskRequest() {
  const request = useRef<symbol | null>(null)
  const [shown, setShown] = useState<symbol | null>(null)
  const cancel = useCallback(() => {
    request.current = null
    setShown(null)
  }, [])
  // Null while another handover is still open.
  const begin = useCallback(() => {
    if (request.current) return null
    const own = Symbol()
    request.current = own
    setShown(own)
    return () => request.current === own
  }, [])
  return { busy: shown !== null, begin, cancel }
}
