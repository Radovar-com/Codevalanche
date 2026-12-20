"use client"
import { useEffect, useRef, useState } from "react"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { translateCodevalancheSettings as t } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { moveAiConnectionsProviderOrder, projectAiConnectionsOrder } from "./aiConnectionsOrder.ts"
import type { AiConnectionsSectionProps } from "./aiConnectionsUiContracts.ts"

type Optimistic = { order: readonly string[]; baseKey: string; generation: number; pending: boolean }
/** Temporary display ordering; the existing fenced Settings writer stays owner. */
export function useAiConnectionsOrder(entries: readonly CodevalancheConfiguredConnection[], ordering: AiConnectionsSectionProps["ordering"]) {
  const [optimistic, setOptimistic] = useState<Optimistic | null>(null)
  const optimisticRef = useRef<Optimistic | null>(null)
  const [announcement, setAnnouncement] = useState("")
  const [error, setError] = useState(false)
  const generation = useRef(0), active = useRef(true), queue = useRef<Promise<void>>(Promise.resolve())
  const latest = useRef({ entries, ordering })
  latest.current = { entries, ordering }
  const authoritativeKey = (ordering?.providerOrder ?? []).join(",")
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => {
    if (!optimistic) return
    if (authoritativeKey === optimistic.order.join(",") || (!optimistic.pending && authoritativeKey !== optimistic.baseKey)) {
      optimisticRef.current = null; setOptimistic(null)
    }
  }, [authoritativeKey, optimistic])
  const projection = projectAiConnectionsOrder(entries, optimistic?.order ?? ordering?.providerOrder ?? [])
  function move(source: string, target: string) {
    const current = latest.current
    if (!current.ordering) return
    const before = optimisticRef.current?.order ?? current.ordering.providerOrder
    const next = moveAiConnectionsProviderOrder(current.entries, before, source, target)
    if (!next) return
    const ownGeneration = ++generation.current
    const staged = { order: next, baseKey: current.ordering.providerOrder.join(","), generation: ownGeneration, pending: true }
    optimisticRef.current = staged; setOptimistic(staged); setError(false)
    const moved = projectAiConnectionsOrder(current.entries, next)
    const provider = moved.groups.find(group => group.familyId === source)?.label
    if (provider) setAnnouncement(t("settings.providers.reorderAnnouncement", { provider, position: moved.brandIds.indexOf(source) + 1, total: moved.brandIds.length }))
    // Keep rapid explicit moves in order; no disabled grip or second writer.
    queue.current = queue.current.catch(() => undefined).then(async () => {
      // Let the parent publish the prior fenced save before its next callback.
      await new Promise(resolve => setTimeout(resolve, 0))
      if (!active.current) return
      await latest.current.ordering?.onChange(next)
    }).then(() => {
      if (!active.current || generation.current !== ownGeneration) return
      const settled = optimisticRef.current
      if (settled) { const nextState = { ...settled, pending: false }; optimisticRef.current = nextState; setOptimistic(nextState) }
    }).catch(() => {
      if (!active.current || generation.current !== ownGeneration) return
      optimisticRef.current = null; setOptimistic(null); setError(true); setAnnouncement(t("settings.aiConnections.operationFailed"))
    })
  }
  return { entries: projection.entries, announcement, error,
    ordering: ordering && projection.brandIds.length > 1 ? { brandIds: projection.brandIds, move } : undefined }
}
