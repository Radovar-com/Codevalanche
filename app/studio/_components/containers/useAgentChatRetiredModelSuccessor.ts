"use client"

import { useEffect, useRef } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { getChatModelShortLabel, type CodevalancheChatModelOption } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { humanizeCodevalancheStudioModelIdForNotice } from "@/app/studio/_components/codevalancheStudioResolvedModelSelection"
import { resolveCodevalancheStudioRetiredModelSuccessor } from "@/app/studio/_components/codevalancheStudioRetiredModelSuccessor"
import type { CodevalancheChatModelsStatus } from "@/app/studio/_components/codevalancheStudioChatModelsResponse"
import type { CodevalancheProviderConnectionEntry } from "@/lib/ai/codevalancheProviderConnections"

/**
 * Moves a saved model the provider no longer lists onto its newest runnable
 * sibling, once, and says so once (see `codevalancheStudioRetiredModelSuccessor.ts`).
 *
 * Only on a list the provider actually answered (`live` / `mixed`): a loading
 * or fallback list is not evidence that a model is gone. The move goes through
 * the picker's own handler, so it is recorded exactly as a pick would be and
 * the next New task opens on the successor instead of repeating this.
 */
export function useAgentChatRetiredModelSuccessor(input: {
  readonly isCurrent: boolean
  readonly readOnlyCatalog?: boolean
  readonly conversationKey: string
  readonly status: CodevalancheChatModelsStatus
  readonly selectedModelId: string
  readonly options: readonly CodevalancheChatModelOption[]
  readonly connections: readonly CodevalancheProviderConnectionEntry[] | null | undefined
  readonly selectModel: (modelId: string) => boolean
  readonly announce: (toast: { kind: "success"; message: string }) => void
}) {
  const handledRef = useRef<string | null>(null)
  const latestRef = useRef(input)
  latestRef.current = input
  const successor = !input.readOnlyCatalog && input.isCurrent && (input.status === "live" || input.status === "mixed")
    ? resolveCodevalancheStudioRetiredModelSuccessor({
        requestedModelId: input.selectedModelId,
        options: input.options,
        connections: input.connections ?? null,
      })
    : null
  const successorId = successor?.id ?? null
  useEffect(() => {
    if (!successorId) return
    const { conversationKey, selectedModelId, options, selectModel, announce } = latestRef.current
    const attempt = `${conversationKey}\u0000${selectedModelId}\u0000${successorId}`
    if (handledRef.current === attempt) return
    handledRef.current = attempt
    const row = options.find((option) => option.id === successorId)
    if (!row || !selectModel(successorId)) return
    announce({
      kind: "success",
      message: studioT("studio.composer.modelReplacedRetired", {
        from: humanizeCodevalancheStudioModelIdForNotice(selectedModelId),
        to: getChatModelShortLabel(row.label),
      }),
    })
  }, [successorId, input.conversationKey, input.selectedModelId])
}
