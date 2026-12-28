import type { CodevalancheDiffStatEntry } from "./diffStatTypes.ts"
import type { CodevalanchePullRequestFileStat } from "../git/prReadModel.ts"

/** Numstat already supplies canonical Git paths and the rename destination. */
export function adaptCodevalancheGitDiffStatEntries(
  files: readonly (Pick<CodevalancheDiffStatEntry, "path" | "originPath"> & {
    /** `null` for a binary file, where Git counts no lines. */
    readonly added: number | null
    readonly deleted: number | null
    readonly binary: boolean
  })[],
  comparison: "staged" | "unstaged",
): readonly CodevalancheDiffStatEntry[] {
  return files.map((file) => {
    const counts = file.added !== null && file.deleted !== null ? { added: file.added, deleted: file.deleted } : null
    // A half-count pair is invalid, not an unknown measurement. A complete entry
    // without counts lets the shared validator withdraw the malformed snapshot.
    const incompletePair = (file.added === null) !== (file.deleted === null)
    return {
      comparison, path: file.path, originPath: file.originPath, counts,
      coverage: incompletePair ? "complete" : file.binary ? "binary" : counts === null ? "unknown" : "complete",
    }
  })
}

/** GitHub's numeric line counts are authoritative; absence of a patch says nothing about binary content. */
export function adaptCodevalanchePullRequestDiffStatEntries(files: readonly CodevalanchePullRequestFileStat[]): readonly CodevalancheDiffStatEntry[] {
  return files.map(file => ({
    comparison: "pull_request", path: file.path, originPath: file.originPath,
    counts: { added: file.added, deleted: file.deleted }, coverage: "complete",
  }))
}
