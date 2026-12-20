export const DEFAULT_WORKSPACE_INVENTORY_OPTIONS = {
  maxBytesPerFile: 262_144,
  maxDepth: 12,
  skipBinary: true,
  maxTotalBytes: 67_108_864,
} as const

export type CodevalancheWorkspaceInventorySkipReason =
  | "size_cap"
  | "binary"
  | "depth_cap"
  | "total_cap"

export type CodevalancheWorkspaceInventoryOptions = {
  maxBytesPerFile?: number
  maxDepth?: number
  skipBinary?: boolean
  maxTotalBytes?: number
  /**
   * Read full content only for these paths; enumerate everything else as
   * scanned-but-empty.
   *
   * Absent means "read everything", which is the only behaviour that existed
   * before and remains the default.
   *
   * This exists for one caller: the search path, once a Rust pre-pass has
   * determined which files can possibly contain the needle. Those files still
   * have to be READ — the report carries their digest, their size and a preview
   * of every match — but the other nine tenths of a workspace do not, and
   * reading them was the entire cost the Rust walk exists to remove.
   *
   * Non-candidates come back with `content: ""`, not `content: null`. The
   * distinction is load-bearing: `null` means "in scope but not read", which the
   * search report publishes as a skipped file with a reason, and a non-candidate
   * is not skipped — it was searched, by Rust, and found nothing. Empty content
   * keeps it counted as scanned and yields no matches, which is exactly what a
   * full read would have yielded.
   */
  contentOnlyFor?: ReadonlySet<string>
  /**
   * Open every file to look for a NUL byte, as `skipBinary` has always done.
   * Defaults to on, which is the behaviour that existed before this option.
   *
   * Turning it off leaves the extension blocklist in place — that check is free
   * — and skips only the half that costs a file handle and a read per entry.
   *
   * Measured on this repository's `lib/`: enumerating and classifying 1,502
   * files costs 507 ms, of which 491 ms is the sniff. Enumeration alone is
   * 16 ms. A caller that is about to open a bounded handful of files anyway can
   * sniff those instead of the whole tree, and discover a mislabelled binary at
   * the moment it opens the file rather than 1,500 opens earlier.
   */
  sniffBinaryContent?: CodevalancheWorkspaceInventorySniffMode
}

/**
 * How widely to apply the NUL-byte sniff.
 *
 * Three values because there are exactly three real needs, and collapsing any
 * two of them silently changes a report:
 *
 * - `true` — every file, the original behaviour. Required by the search report,
 *   which lists non-matching binaries in `skippedFiles` with a reason; a caller
 *   that skipped them would publish a shorter exclusion list and present it as
 *   the same answer.
 * - `"candidatesOnly"` — only the files named in `contentOnlyFor`. For a caller
 *   that will open exactly those, needs their classification, and never looks
 *   at the rest — a single-file edit, for instance.
 * - `false` — nobody. For a caller that classifies by extension and defers the
 *   rest, like the context pack, which opens its twelve choices afterwards.
 */
type CodevalancheWorkspaceInventorySniffMode = boolean | "candidatesOnly"

export type CodevalancheWorkspaceInventoryFile = {
  path: string
  content: string | null
  sizeBytes: number
  skipReason?: CodevalancheWorkspaceInventorySkipReason
}
