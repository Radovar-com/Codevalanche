/**
 * `list-tree` and `read-blob` are the restore lane's only readers. Both are
 * read-only and neither can materialize a file: `ls-tree`/`cat-file` write to
 * stdout, never to the work tree, so the filter gate in
 * `isMaterializingGitCommand` has nothing to guard here.
 *
 * Neither takes a caller-supplied PATH in argv. `list-tree` returns the whole
 * tree->oid mapping in one call and `read-blob` addresses content by 40-hex oid
 * only, so no workspace path text ever reaches Git's argument parser and the
 * `tree:path` revision syntax (with its `:`/`^`/`~` peeling) is never used.
 */
export type CodevalancheCheckpointGitOperation =
  | { kind: "hash-paths"; paths: string[] }
  | { kind: "write-index"; entries: Array<{ path: string; oid: string }> }
  | { kind: "list-index" }
  | { kind: "write-tree" }
  | { kind: "object-format" }
  | { kind: "resolve-tree"; ref: string }
  | { kind: "verify-tree"; treeSha1: string }
  | { kind: "list-tree"; treeSha1: string }
  | { kind: "read-blob"; oid: string }

export function prepareCodevalancheCheckpointGitOperation(operation: CodevalancheCheckpointGitOperation): {
  args: string[]
  stdin?: string
} {
  if (operation.kind === "hash-paths") {
    assertCheckpointPaths(operation.paths)
    return {
      args: ["hash-object", "-w", "--stdin-paths", "--no-filters"],
      stdin: operation.paths.length ? `${operation.paths.join("\n")}\n` : "",
    }
  }
  if (operation.kind === "write-index") {
    assertCheckpointPaths(operation.entries.map((entry) => entry.path))
    for (const entry of operation.entries) {
      if (!/^[a-f0-9]{40}$/.test(entry.oid)) throw new Error("codevalanche_checkpoint_git_oid_invalid")
    }
    return {
      args: ["update-index", "-z", "--index-info"],
      stdin: operation.entries.map((entry) => `100644 ${entry.oid}\t${entry.path}\0`).join(""),
    }
  }
  if (operation.kind === "list-index") return { args: ["ls-files", "--stage", "-z"] }
  if (operation.kind === "write-tree") return { args: ["write-tree"] }
  if (operation.kind === "object-format") return { args: ["rev-parse", "--show-object-format"] }
  if (operation.kind === "resolve-tree") {
    if (!/^refs\/codevalanche\/checkpoints\/[a-f0-9]{64}$/.test(operation.ref)) {
      throw new Error("codevalanche_checkpoint_git_ref_invalid")
    }
    return { args: ["rev-parse", "--verify", `${operation.ref}^{tree}`] }
  }
  if (operation.kind === "verify-tree") {
    assertCheckpointObjectId(operation.treeSha1, "tree")
    return {
      args: [
        "fsck",
        "--strict",
        "--no-reflogs",
        "--no-progress",
        "--no-dangling",
        operation.treeSha1,
      ],
    }
  }
  if (operation.kind === "list-tree") {
    assertCheckpointObjectId(operation.treeSha1, "tree")
    // `--full-tree` pins enumeration to the tree root regardless of the process
    // cwd, and `-z` makes the record framing NUL-delimited so a path containing
    // a newline cannot forge an extra record in the parser.
    return { args: ["ls-tree", "-r", "-z", "--full-tree", operation.treeSha1] }
  }
  if (operation.kind === "read-blob") {
    assertCheckpointObjectId(operation.oid, "blob")
    return { args: ["cat-file", "blob", operation.oid] }
  }
  // Fail-closed: an operation kind added to the union without an argument shape
  // reviewed here is refused rather than falling through to whatever the last
  // branch happened to be.
  throw new Error(
    `codevalanche_checkpoint_git_operation_unsupported:${String((operation as { kind?: unknown }).kind ?? "unknown")}`,
  )
}

function assertCheckpointObjectId(value: string, label: "tree" | "blob") {
  if (!/^[a-f0-9]{40}$/.test(value)) {
    throw new Error(`codevalanche_checkpoint_git_${label}_invalid`)
  }
}

function assertCheckpointPaths(paths: string[]) {
  if (paths.some((value, index) =>
    !value || value.includes("\0") || /[\r\n]/.test(value) || (index > 0 && value <= paths[index - 1]!))) {
    throw new Error("codevalanche_checkpoint_git_paths_invalid")
  }
}
