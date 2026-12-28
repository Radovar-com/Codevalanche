import type { MixHistory, Montage } from "../../../../lib/desktop/video/model.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { direction } from "./direction.ts"
import { cutLayer, layers, place, reviewSteps, type Layer } from "./layerState.ts"

type ConflictChoice = "mine" | "original"

function differences(a: Layer, b: Layer) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof Layer)[])
  return [...keys].filter(k => a[k] !== b[k])
}

// A cut can move an envelope to the new track or give both halves their own
// envelope. Replay the cut with the saved IDs so old projects also work. A
// manually duplicated envelope, even one with identical gain, is independent.
function levelOrigins(versions: Montage[]) {
  const origins = new Map<string, Pick<Layer, "id" | "target">>()
  for (let i = 1; i < versions.length; ++i) {
    const before = layers(versions[i - 1]), after = layers(versions[i])
    if (after.length <= before.length || !before.some(a => a.kind === "level")) continue
    const previous = new Map(before.map(a => [a.id, a]))
    const left = after.find(a => a.length < (previous.get(a.id)?.length ?? 0))
    if (!left || (!left.sound && left.kind !== "level")) continue
    const rightIds = new Map(after.map((a, index) => [a.id, after[index + 1]?.id]))
    const parents = new Map<string, Layer>()
    const replay = cutLayer(before, previous.get(left.id)!, left.start + left.length, from => {
      const id = rightIds.get(from.id) ?? ""
      parents.set(id, from)
      return id
    })
    if (replay.list.length !== after.length || replay.list.some((a, n) => differences(a, after[n]).length)) continue
    for (const a of after) {
      if (a.kind !== "level") continue
      const parent = parents.get(a.id) ?? previous.get(a.id)
      if (!parent || (parent.id === a.id && parent.target === a.target)) continue
      origins.set(a.id, { id: origins.get(parent.id)?.id ?? parent.id, target: a.target })
    }
  }
  return origins
}

// Only subtract links that survived continuously since this acceptance. A
// later removal and manual re-add makes that link the author's decision.
function withoutSuggestions(versions: Montage[], index: number) {
  const before = direction.get(versions[index - 1])
  const after = direction.get(versions[index])
  const current = direction.get(versions[versions.length - 1])
  if (!after || !current || before === after) return
  let changed = false
  const notes = current.notes.map(note => {
    const proposed = after.notes.find(n => n.id === note.id)
    if (!proposed?.links.length) return note
    const prior = before?.notes.find(n => n.id === note.id)
    const links = note.links.filter(key => prior?.links.includes(key) || !proposed.links.includes(key) ||
      versions.slice(index + 1).some(m => !direction.get(m)?.notes.find(n => n.id === note.id)?.links.includes(key)))
    if (links.length === note.links.length) return note
    changed = true
    return { ...note, links }
  })
  if (changed) return { ...current, notes }
}

// A decision belongs to an edge in this history, never to its translated label.
// Removing a batch adds a step. Undo, Redo and a saved timeline retain both sides.
function* available(h: MixHistory) {
  const versions = [...h.past, h.present]
  const origins = levelOrigins(versions)
  const removed = new Set<string>()
  const claimed = new Set<string>()
  for (let i = versions.length - 1; i > 0; --i) {
    const event = reviewSteps.get(versions[i])
    if (!event) continue
    // History restore can revisit exactly the same state. Its immediate
    // predecessor then belongs to a different edit, not to this decision.
    if (versions.slice(0, i).some(m => reviewSteps.get(m)?.id === event.id &&
        reviewSteps.get(m)?.kind === event.kind)) continue
    if (event.kind === "remove") {
      removed.add(event.id)
      continue
    }
    if (removed.has(event.id)) continue
    const original = new Map(layers(versions[i - 1]).map(a => [a.id, a]))
    const applied = new Map(layers(versions[i]).map(a => [a.id, a]))
    // A later adjustment may depend on the very object an earlier request
    // created. Offer the earlier batch once the dependent one is out of the way.
    const touched = [...applied.values()].filter(a => {
      const before = original.get(a.id)
      return !before || differences(before, a).length
    })
    const dependent = touched.some(a => claimed.has(a.id))
    for (const a of touched) claimed.add(a.id)
    if (dependent) continue
    const story = withoutSuggestions(versions, i)
    const conflicts: Layer[] = []
    const changes = new Map<string, Layer | null>()
    for (const current of layers(h.present)) {
      const origin = origins.get(current.id)
      const inserted = origin && !original.has(origin.id) && applied.get(origin.id)
      const after = inserted ? { ...inserted, id: current.id, target: origin.target } : applied.get(current.id)
      if (!after) continue
      const before = original.get(current.id)
      if (!before) {
        // Later edits to an inserted object belong to the author, even a renamed title.
        if (differences(current, after).length) conflicts.push(current)
        changes.set(current.id, null)
        continue
      }
      const fields = differences(before, after).filter(k => current[k] !== before[k])
      if (!fields.length) continue
      if (fields.some(k => current[k] !== after[k]) || current.protected) conflicts.push(current)
      const restored = { ...current }
      for (const k of fields) {
        if (Object.hasOwn(before, k)) Object.assign(restored, { [k]: before[k] })
        else delete restored[k]
      }
      changes.set(current.id, restored)
    }
    if (!changes.size && !story) continue
    yield {
      id: event.id, step: i, label: h.pastLabels[i - 1], conflicts,
      remove(label: string, choice?: ConflictChoice) {
        if (conflicts.length && !choice) throw new MixError("arrangement_invalid")
        const result = layers(h.present).flatMap(current => {
          if (!changes.has(current.id) || (choice === "mine" && conflicts.includes(current))) return [current]
          const next = changes.get(current.id)
          return next ? [next] : []
        })
        const next = place(h, result, label)
        if (story) direction.set(next.present, story)
        reviewSteps.set(next.present, { id: event.id, kind: "remove" })
        return next
      },
    }
  }
}

export function agentReviews(h: MixHistory) {
  return [...available(h)]
}

export function agentReview(h: MixHistory) {
  return agentReviews(h)[0]
}
