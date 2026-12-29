import { MixError } from "../../../../lib/desktop/video/error.ts"
import { isMixRecent } from "../../../../lib/generated/contracts/mix-replies.ts"
import type { MixRecent, MixSave } from "../../../../lib/desktop/video/library.ts"
import { restoreHistory, serializeHistory, type MixHistory } from "../../../../lib/desktop/video/model.ts"
import { maxSourceBytes } from "../../../../lib/desktop/video/renderPlan.ts"

export function ensure(ok: unknown, code = "mix_project_corrupt"): asserts ok {
  if (!ok) throw new MixError(code)
}

export function projectId(id: string) {
  ensure(typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
  return id
}

export function projectName(name: string) {
  ensure(typeof name === "string" && name.trim() && name.length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(name), "mix_project_name")
  return name.trim()
}

export function summary(raw: unknown, scope: string, id?: string): MixRecent {
  ensure(isMixRecent(raw))
  const r = raw
  ensure(r.version === 2 && r.scope === scope && (id === undefined || r.id === id))
  ensure(Number.isSafeInteger(r.revision) && r.revision > 0 && r.revision < Number.MAX_SAFE_INTEGER)
  ensure(Number.isSafeInteger(r.size) && r.size > 0 && r.size <= maxSourceBytes)
  ensure(Number.isSafeInteger(r.durationMs) && r.durationMs > 0 && r.durationMs <= 300_000)
  ensure(Number.isSafeInteger(r.updatedAt) && r.updatedAt > 0 && r.updatedAt <= 8_640_000_000_000_000)
  return { id: projectId(r.id), name: projectName(r.name), size: r.size, durationMs: r.durationMs,
    revision: r.revision, updatedAt: r.updatedAt }
}

function selection(history: MixHistory, marker: number, activePlatform: unknown) {
  const variant = history.present.variants.find(v => v.platform === activePlatform)
  ensure(variant && Number.isSafeInteger(marker) && marker >= 0 && marker < history.sourceDurationMs)
  return { history, marker, activePlatform: variant.platform }
}

export function encodeEdit(input: MixSave) {
  const { file, history, marker, activePlatform } = input
  ensure(file instanceof File && file.size > 0 && file.size <= maxSourceBytes, "mix_project_source")
  const serialized = serializeHistory(history)
  selection(restoreHistory(serialized, history.sourceDurationMs), marker, activePlatform)
  return { history: serialized, marker, activePlatform }
}

export function decodeEdit(raw: unknown, durationMs: number) {
  ensure(raw && typeof raw === "object")
  const edit = raw as ReturnType<typeof encodeEdit>
  return selection(restoreHistory(edit.history, durationMs), edit.marker, edit.activePlatform)
}

// A user-supplied export of the original envelope. No automatic pairing by name or duration.
// Preview the result against the selected clip before explicitly saving it as a new project.
export function importLegacyProject(raw: string, file: File, durationMs: number): MixSave {
  ensure(typeof raw === "string" && raw.length <= 11_001_024)
  const data = JSON.parse(raw)
  ensure(data && typeof data === "object" && Object.keys(data).every(k => ["history", "marker", "activePlatform"].includes(k)))
  const history = restoreHistory(data.history, durationMs)
  return { file, ...selection(history, data.marker ?? 0, data.activePlatform ?? history.present.variants[0].platform) }
}
