/** What reading a session record back came to. */
import type { CodevalancheSessionSnapshot, CodevalancheSessionSnapshotDegradation } from "./sessionSnapshotContract.ts"

export type CodevalancheSessionSnapshotGenerationReason =
  | "missing"
  | "unreadable"
  | "checksum_mismatch"
  | "refused"

export type CodevalancheSessionSnapshotLoad =
  | { readonly state: "empty" }
  | {
      readonly state: "loaded"
      readonly source: "current"
      readonly snapshot: CodevalancheSessionSnapshot
      readonly degraded: readonly CodevalancheSessionSnapshotDegradation[]
    }
  | {
      readonly state: "recovered"
      readonly source: "previous"
      readonly snapshot: CodevalancheSessionSnapshot
      readonly degraded: readonly CodevalancheSessionSnapshotDegradation[]
      readonly reason: `current_${CodevalancheSessionSnapshotGenerationReason}`
    }
  | {
      readonly state: "corrupt"
      readonly reason: `current_${CodevalancheSessionSnapshotGenerationReason}`
      readonly previousReason: `previous_${CodevalancheSessionSnapshotGenerationReason}`
    }
