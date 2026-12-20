"use client"
import { useLayoutEffect, useRef } from "react"
import type { CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../../lib/ai/codevalancheProviderConnections.ts"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import type { CodevalancheChatModelsStatus } from "../codevalancheStudioChatModelsResponse.ts"
import { resolveCodevalancheStudioSideChatModelRecovery, type CodevalancheSideChatModelSource } from "../codevalancheStudioSideChatModelRecovery.ts"
import { humanizeCodevalancheStudioModelIdForNotice } from "../codevalancheStudioResolvedModelSelection.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"

/** A scoped repair before paint, with the catalog and current owner rechecked at commit. */
export function useAgentChatSideChatModelRecovery(input: {
  source?: CodevalancheSideChatModelSource
  workspaceId: string
  conversationKey: string
  authorityIdentity: string
  isCurrent: boolean
  readOnly: boolean
  status: CodevalancheChatModelsStatus
  selectedModelId: string | null
  selectedModelChoice: CodevalancheRunModelChoice | null
  options: readonly CodevalancheChatModelOption[]
  connections?: readonly CodevalancheProviderConnectionEntry[] | null
  canCommit?: () => boolean
  select: (option: CodevalancheChatModelOption) => boolean
  announce: (notice: { kind: "success"; message: string }) => void
}) {
  const latest = useRef(input)
  latest.current = input
  const handled = useRef<string | null>(null)
  const resolve = (value: typeof input) => {
    if (!value.source || !value.isCurrent || value.readOnly || !["live", "mixed"].includes(value.status)) return null
    const parent = value.source.parent
    if (parent && (!parent.isCurrent || parent.workspaceId !== value.workspaceId || parent.authorityIdentity !== value.authorityIdentity)) return null
    return resolveCodevalancheStudioSideChatModelRecovery({
      selectedModelId: value.selectedModelId, selectedModelChoice: value.selectedModelChoice,
      parent,
      options: value.options, connections: value.connections,
    })
  }
  const target = resolve(input)
  useLayoutEffect(() => {
    const current = latest.current
    if (!target || current.conversationKey !== input.conversationKey || current.authorityIdentity !== input.authorityIdentity
      || current.canCommit?.() === false || resolve(current) !== target) return
    const key = JSON.stringify([current.conversationKey, current.authorityIdentity, current.selectedModelId, target.id, target.modelChoice])
    if (handled.current === key || !current.select(target)) return
    handled.current = key
    // A side chat or mission worker with no model of its own only takes the
    // parent's: nothing was replaced, so nothing is announced (owner, 8 Nov
    // 2026: "is no longer offered" with no model named, or twice).
    const from = current.selectedModelId?.trim() || current.selectedModelChoice?.modelId?.trim() || ""
    if (!from || from === target.id || from === target.modelChoice?.modelId) return
    current.announce({ kind: "success", message: studioT("studio.composer.modelReplacedRetired", {
      from: humanizeCodevalancheStudioModelIdForNotice(from), to: target.label,
    }) })
  }, [target, input.conversationKey, input.authorityIdentity, input.isCurrent, input.readOnly, input.status])
}
