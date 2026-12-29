import type { MixHistory, MixPlatform } from "./model.ts"

/** Dates are epoch milliseconds. Revision is the storage revision, independent of Undo. */
export type MixRecent = {
  id: string
  name: string
  revision: number
  updatedAt: number
  durationMs: number
  size: number
}

type MixEdit = { file: File, history: MixHistory, marker: number, activePlatform: MixPlatform }
export type MixProjectV2 = MixRecent & MixEdit & { version: 2 }

export type MixSave = MixEdit & { name?: string } & (
  | { id?: never, revision?: never }
  | { id: string, revision: number }
)

/** One instance per scope. Save creates only when both id and revision are absent.
 * Updates require the original File instance and the last confirmed storage revision.
 * A stale revision (including a deleted project) rejects with "mix_project_conflict".
 */
export interface MixLibrary {
  list(signal?: AbortSignal): Promise<MixRecent[]>
  open(id: string, signal?: AbortSignal): Promise<MixProjectV2>
  save(input: MixSave, signal?: AbortSignal): Promise<MixRecent>
  rename(id: string, revision: number, name: string, signal?: AbortSignal): Promise<MixRecent>
  remove(id: string, revision: number, signal?: AbortSignal): Promise<void>
}
