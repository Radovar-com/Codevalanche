export function preview(paths = ["a.txt", "b.txt"], token = "b") {
  return {
    workspaceId: "w", query: "foo", replacement: "", fileCount: paths.length,
    matchCount: paths.length, selectedCount: paths.length, totalByteDelta: -3 * paths.length,
    planSha256: token.repeat(64), generatedAt: "2000-01-01T00:00:00Z", refusals: [],
    files: paths.map(path => ({
      path, preimageSha256: "a".repeat(64), postimageSha256: "c".repeat(64), matchCount: 1,
      previousSizeBytes: 3, nextSizeBytes: 0, byteDelta: -3, hunksTruncated: false,
      hunks: [{ lineNumber: 1, before: "foo", after: "" }],
    })),
  }
}

export const applied = {
  ok: true, runId: "r", undoSnapshotId: "u", changedPaths: ["a.txt", "b.txt"], plan: preview(),
}
