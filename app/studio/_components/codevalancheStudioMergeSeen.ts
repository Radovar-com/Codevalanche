import { useEffect, useSyncExternalStore } from "react"
import type { MergeCardSpec } from "./codevalancheStudioMergeCardModel.ts"

/**
 * N02: a yes on held files is for the content they had when the owner saw the card. The engine reads
 * them again by itself and the card looks the same, so the version first shown is kept here, once for
 * both places that show the card (the project's bar and the agent's window), while the app is open.
 * On a card opened again, the engine says whether they are still what the check left (`changed`).
 * A card whose content is another one says so, and can be agreed to only after a new look.
 */
export type MergeCardShown = { assignmentId: string; version: string | undefined; changed?: boolean }
type SeenMerge = { version: string; changed: boolean }
const seen = new Map<string, SeenMerge>(), listeners = new Set<() => void>()

function keep(assignmentId: string, entry: SeenMerge | null): void {
  if (entry) seen.set(assignmentId, entry)
  else if (!seen.delete(assignmentId)) return
  for (const listener of [...listeners]) listener()
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

const AGREE = new Set(["merge_with", "merge_without"])
const SETTLED = new Set(["delivered", "merged", "declined", "undone"])
/** Handled by the card itself, never sent to the engine. */
export const CODEVALANCHE_STUDIO_MERGE_REVIEW = "merge_review"

/** The held card once its content changed; `look`: the owner has not looked at it since. */
function changedCard(spec: MergeCardSpec, look: boolean): MergeCardSpec {
  return { ...spec,
    lead: [{ key: "studio.snapshot.filesChanged" }, ...spec.lead ?? []],
    // The check ran on what was there before.
    lines: spec.lines.filter(line => line.key !== "studio.coordinator.evidence.verified" && line.key !== "studio.coordinator.mergeCard.readyCovers"),
    actions: look ? [{ taskAction: CODEVALANCHE_STUDIO_MERGE_REVIEW, label: "studio.coordinator.review", primary: true }, ...spec.actions.filter(action => !AGREE.has(action.taskAction))] : spec.actions }
}

export function useCodevalancheStudioMergeSeen(spec: MergeCardSpec, state: string | undefined, shown: MergeCardShown | undefined): { spec: MergeCardSpec; look: boolean; reviewed: () => void } {
  const id = shown?.assignmentId, version = shown?.version, changed = shown?.changed === true
  const entry = useSyncExternalStore(subscribe, () => id ? seen.get(id) : undefined, () => undefined)
  const held = !!id && !!version && spec.actions.some(action => AGREE.has(action.taskAction))
  const settled = !!id && !!state && SETTLED.has(state)
  useEffect(() => {
    if (held && !changed && !seen.has(id)) keep(id, { version, changed: false })
    else if (settled) keep(id, null)
  }, [held, changed, settled, id, version])
  const look = held && (entry ? entry.version !== version : changed)
  return { look, spec: held && (look || changed || entry?.changed) ? changedCard(spec, look) : spec,
    reviewed: () => { if (held) keep(id, { version, changed: true }) } }
}
