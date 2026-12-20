"use client"

import { useEffect, useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from "react"
import { CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY, readCodevalancheStudioComposerSendOnOpenToken, isSameCodevalancheStudioFirstRunModelBinding } from "../codevalancheStudioComposerFirstRun.ts"
import { applyCodevalancheStudioModelAccountSelections, applyCodevalancheStudioModelHarnessSelections, type CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import { rememberCodevalancheStudioModelAccountSelections, type CodevalancheStudioModelAccountMemory } from "../codevalancheStudioModelPickerAccountMemory.ts"
import { resolveCodevalancheStudioModelSelection } from "../codevalancheStudioResolvedModelSelection.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../../lib/ai/codevalancheProviderConnections.ts"
import { readCodevalancheDesktopModelsAuthoritySnapshot, subscribeCodevalancheDesktopModelsAuthoritySnapshot } from "../../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"

const noSnapshot = () => null
export function useCodevalancheFirstRunAuthorityGeneration(): string | null {
  const snapshot = useSyncExternalStore(subscribeCodevalancheDesktopModelsAuthoritySnapshot, readCodevalancheDesktopModelsAuthoritySnapshot, noSnapshot)
  return snapshot?.answerError === null ? snapshot.generation : null
}

export function resolveCodevalancheFirstRunComposerBinding(input: {
  raw: string | null
  workspaceId: string
  conversationId: string
  options: readonly CodevalancheChatModelOption[]
  connections: readonly CodevalancheProviderConnectionEntry[]
  accounts: Readonly<Record<string, string>>
  harnesses: Readonly<Record<string, string>>
  nowMs: number
  catalogGeneration?: string | null
  readOnlyCatalog?: boolean
}) {
  const unchanged = { accounts: input.accounts, harnesses: input.harnesses }
  if (input.readOnlyCatalog) return unchanged
  const token = readCodevalancheStudioComposerSendOnOpenToken(input.raw)
  const binding = token?.modelBinding
  if (!binding || token?.workspaceId !== input.workspaceId || token.conversationId !== input.conversationId
    || token.expiresAtMs === null || input.nowMs > token.expiresAtMs) return unchanged
  if (binding.catalogGeneration !== undefined && binding.catalogGeneration !== input.catalogGeneration) return unchanged
  const option = input.options.find((candidate) => candidate.id === binding.modelId)
  if (!option?.modelChoice || option.modelChoice.driverId !== binding.modelChoice.driverId
    || option.modelChoice.modelId !== binding.modelChoice.modelId) return unchanged
  // A remembered account is selectable only while the current host still names it.
  if (option.modelChoice.connectionId !== binding.modelChoice.connectionId
    && !option.connections?.some((account) => account.connectionId === binding.modelChoice.connectionId)) return unchanged
  if (option.modelChoice.harnessConnectionId !== binding.modelChoice.harnessConnectionId) return unchanged
  const driver = binding.modelChoice.driverId
  const accounts = input.accounts[driver] === binding.modelChoice.connectionId ? input.accounts : { ...input.accounts, [driver]: binding.modelChoice.connectionId }
  const harnesses = !binding.modelChoice.harnessId || input.harnesses[driver] === binding.modelChoice.harnessId ? input.harnesses : { ...input.harnesses, [driver]: binding.modelChoice.harnessId }
  const adjusted = applyCodevalancheStudioModelHarnessSelections(applyCodevalancheStudioModelAccountSelections([option], accounts), harnesses)
  const resolved = resolveCodevalancheStudioModelSelection({ requestedModelId: binding.modelId, options: adjusted, connections: input.connections })
  if (!resolved.runnable || !resolved.option?.modelChoice || !isSameCodevalancheStudioFirstRunModelBinding(binding, { modelId: resolved.option.id, modelChoice: resolved.option.modelChoice, ...(input.catalogGeneration ? { catalogGeneration: input.catalogGeneration } : {}) })) return unchanged
  return { accounts, harnesses }
}

/** Adopt the guide's explicit choice in this conversation's existing memory only. */
export function useCodevalancheFirstRunComposerBinding(input: Parameters<typeof resolveCodevalancheFirstRunComposerBinding>[0] & {
  conversationKey: string
  setAccounts: Dispatch<SetStateAction<CodevalancheStudioModelAccountMemory>>
  setHarnesses: Dispatch<SetStateAction<CodevalancheStudioModelAccountMemory>>
}) {
  const catalogGeneration = useCodevalancheFirstRunAuthorityGeneration()
  const selection = useMemo(() => resolveCodevalancheFirstRunComposerBinding({ ...input, catalogGeneration }), [input.raw, input.workspaceId, input.conversationId, input.options, input.connections, input.accounts, input.harnesses, input.nowMs, input.readOnlyCatalog, catalogGeneration])
  useEffect(() => {
    if (selection.accounts !== input.accounts) input.setAccounts((previous) => rememberCodevalancheStudioModelAccountSelections(previous, input.conversationKey, selection.accounts))
    if (selection.harnesses !== input.harnesses) input.setHarnesses((previous) => rememberCodevalancheStudioModelAccountSelections(previous, input.conversationKey, selection.harnesses))
  }, [selection, input.accounts, input.harnesses, input.conversationKey, input.setAccounts, input.setHarnesses])
  return selection
}

export function readCodevalancheFirstRunComposerToken(): string | null {
  try { return typeof window === "undefined" ? null : window.sessionStorage.getItem(CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY) }
  catch { return null }
}
