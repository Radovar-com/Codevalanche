/**
 * The answers of the saved session, as the window reads them. The record itself
 * is kept by `codevalanche-projects/src/recovery_snapshot.rs`.
 */
import type { CodevalancheSessionSnapshot } from "./sessionSnapshotContract.ts"
import type { CodevalancheSessionSnapshotLoad } from "./sessionSnapshotLoadTypes.ts"
export type { CodevalancheSessionSnapshotLoad } from "./sessionSnapshotLoadTypes.ts"

type CodevalancheSessionSnapshotPaths = {
  readonly directory: string
  readonly current: string
  readonly previous: string
  readonly lock: string
}

export type CodevalancheSessionSnapshotSave =
  | { readonly state: "saved"; readonly revision: number; readonly savedAt: string }
  /** `earlierRun`: written before the app started, so the window that wrote it is gone. */
  | { readonly state: "conflict"; readonly stored: CodevalancheSessionSnapshot; readonly earlierRun?: boolean }
  | { readonly state: "stale"; readonly stored: CodevalancheSessionSnapshot }
  | { readonly state: "failed"; readonly reason: string }

/** The record a window was shown and claims. It holds for exactly that writer and revision. */
export type CodevalancheSessionTakeOver = Pick<CodevalancheSessionSnapshot, "writerId" | "revision">

export type CodevalancheSessionSnapshotStore = {
  /** A record another writer holds is replaced only when `takeOver` names it. */
  save(snapshot: CodevalancheSessionSnapshot, takeOver?: CodevalancheSessionTakeOver): CodevalancheSessionSnapshotSave
  load(): CodevalancheSessionSnapshotLoad
  clear(): void
  readonly paths: CodevalancheSessionSnapshotPaths
}
