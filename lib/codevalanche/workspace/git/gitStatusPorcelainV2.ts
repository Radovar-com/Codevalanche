/**
 * `git status --porcelain=v2 --branch` read model.
 *
 * The parser is pure: string in, typed model out. It never shells out, never
 * touches the filesystem, and never returns a partial reading — every record
 * Git can emit in porcelain v2 is either understood completely or refused with
 * a typed error naming the record that broke. A partially parsed status is
 * indistinguishable from a clean tree at the call site, which is exactly the
 * failure mode that makes a Git surface lie about what is about to be
 * committed.
 *
 * Two framings are supported because both appear in practice:
 *   - "nul"  — `-z`: records are NUL-terminated and paths are NEVER C-quoted.
 *              This is the only framing that survives a path containing a
 *              newline, and it is what the reader asks Git for.
 *   - "line" — the default: records are LF- (or, on captured Windows output,
 *              CRLF-) terminated and paths carrying control characters, quotes,
 *              backslashes or non-ASCII bytes arrive C-quoted.
 */

export type CodevalancheGitStatusFraming = "nul" | "line"

export type CodevalancheGitReadModelErrorCode =
  | "status_framing_invalid"
  | "status_branch_header_missing"
  | "status_branch_header_duplicate"
  | "status_branch_header_invalid"
  | "status_branch_ab_without_upstream"
  | "status_header_unrecognized"
  | "status_header_after_entries"
  | "status_entry_invalid"
  | "status_entry_unrecognized"
  | "status_rename_origin_missing"
  | "status_path_empty"
  | "status_path_quote_invalid"
  | "status_command_failed"
  | "head_read_failed"
  | "index_read_failed"
  | "worktree_entry_invalid"
  | "worktree_entry_orphaned"
  | "worktree_attribute_unrecognized"
  | "ref_record_invalid"
  | "ref_capture_failed"
  | "numstat_framing_invalid"
  | "numstat_record_invalid"
  | "numstat_counts_invalid"
  | "numstat_rename_requires_nul_framing"
  | "numstat_rename_origin_missing"
  | "numstat_command_failed"

/**
 * Every refusal names the record that produced it. A caller that catches this
 * has enough to show the user which line of Git output Codevalanche would not
 * interpret, instead of an unattributable "git failed".
 */
export class CodevalancheGitReadModelError extends Error {
  readonly code: CodevalancheGitReadModelErrorCode
  readonly detail: string

  constructor(code: CodevalancheGitReadModelErrorCode, detail: string) {
    super(`codevalanche_git_read_model_${code}: ${detail}`)
    this.name = "CodevalancheGitReadModelError"
    this.code = code
    this.detail = detail
  }
}

type CodevalancheGitStatusEntryKind =
  | "ordinary"
  | "renamed"
  | "copied"
  | "unmerged"
  | "untracked"
  | "ignored"

export type CodevalancheGitStatusEntry = {
  readonly kind: CodevalancheGitStatusEntryKind
  /** Repository-relative, forward slashes, decoded (never still C-quoted). */
  readonly path: string
  /** Rename/copy source. `null` for every other kind. */
  readonly originPath: string | null
  /** Rename/copy similarity, 0..100. `null` for every other kind. */
  readonly similarityScore: number | null
  /** Git's index column. `.` means the index matches HEAD. */
  readonly indexStatus: string
  /** Git's worktree column. `.` means the worktree matches the index. */
  readonly worktreeStatus: string
  /** The 4-character submodule field, or `null` for untracked/ignored. */
  readonly submodule: string | null
  readonly headMode: string | null
  readonly indexMode: string | null
  readonly worktreeMode: string | null
  readonly headOid: string | null
  readonly indexOid: string | null
  /** Unmerged only: the three stage modes, in stage order 1,2,3. */
  readonly stageModes: readonly string[] | null
  /** Unmerged only: the three stage object ids, in stage order 1,2,3. */
  readonly stageOids: readonly string[] | null
}

type CodevalancheGitBranchStatus = {
  /**
   * HEAD's commit, or `null` on an unborn HEAD (Git prints `(initial)`).
   * `null` is a real state, not an absence of information.
   */
  readonly headOid: string | null
  /** Branch short name, or `null` when HEAD is detached. */
  readonly headBranch: string | null
  readonly detached: boolean
  readonly upstream: string | null
  /** `null` when there is no upstream to be ahead or behind of. */
  readonly ahead: number | null
  readonly behind: number | null
  /** Present only when Git was asked for `--show-stash`. */
  readonly stashEntries: number | null
}

export type CodevalancheGitStatusReadModel = {
  readonly branch: CodevalancheGitBranchStatus
  /** Every entry, in the order Git emitted it. */
  readonly entries: readonly CodevalancheGitStatusEntry[]
  /**
   * The groups are independent readings of one file, not a partition: a file
   * staged and then edited again truthfully appears in both `staged` and
   * `unstaged`, because both statements are true of it.
   */
  readonly staged: readonly CodevalancheGitStatusEntry[]
  readonly unstaged: readonly CodevalancheGitStatusEntry[]
  readonly untracked: readonly CodevalancheGitStatusEntry[]
  readonly conflicted: readonly CodevalancheGitStatusEntry[]
  readonly ignored: readonly CodevalancheGitStatusEntry[]
  /** Ignored files do not make a tree dirty; everything else does. */
  readonly clean: boolean
}

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MODE_RE = /^[0-7]{6}$/
const STATUS_COLUMN_RE = /^[.MTADRCU]$/
const SUBMODULE_RE = /^(?:N\.\.\.|S[C.][M.][U.])$/

export function parseCodevalancheGitStatusPorcelainV2(
  raw: string,
  options: { readonly framing: CodevalancheGitStatusFraming },
): CodevalancheGitStatusReadModel {
  const framing = options.framing
  if (framing !== "nul" && framing !== "line") {
    throw new CodevalancheGitReadModelError("status_framing_invalid", String(framing))
  }

  const records = splitStatusRecords(raw, framing)
  const entries: CodevalancheGitStatusEntry[] = []
  let headOid: string | null | undefined
  let headBranch: string | null | undefined
  let upstream: string | null = null
  let ahead: number | null = null
  let behind: number | null = null
  let stashEntries: number | null = null
  let sawAbHeader = false
  let sawEntry = false

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] as string
    if (record.length === 0) continue

    if (record.startsWith("# ")) {
      // Headers precede entries. A header after an entry means the records were
      // reordered or spliced, and the branch reading can no longer be trusted.
      if (sawEntry) throw new CodevalancheGitReadModelError("status_header_after_entries", record)
      const header = record.slice(2)
      if (header.startsWith("branch.oid ")) {
        if (headOid !== undefined) {
          throw new CodevalancheGitReadModelError("status_branch_header_duplicate", record)
        }
        const value = header.slice("branch.oid ".length)
        if (value === "(initial)") headOid = null
        else if (OID_RE.test(value)) headOid = value
        else throw new CodevalancheGitReadModelError("status_branch_header_invalid", record)
        continue
      }
      if (header.startsWith("branch.head ")) {
        if (headBranch !== undefined) {
          throw new CodevalancheGitReadModelError("status_branch_header_duplicate", record)
        }
        const value = header.slice("branch.head ".length)
        if (!value) throw new CodevalancheGitReadModelError("status_branch_header_invalid", record)
        headBranch = value === "(detached)" ? null : value
        continue
      }
      if (header.startsWith("branch.upstream ")) {
        if (upstream !== null) {
          throw new CodevalancheGitReadModelError("status_branch_header_duplicate", record)
        }
        const value = header.slice("branch.upstream ".length)
        if (!value) throw new CodevalancheGitReadModelError("status_branch_header_invalid", record)
        upstream = value
        continue
      }
      if (header.startsWith("branch.ab ")) {
        if (sawAbHeader) {
          throw new CodevalancheGitReadModelError("status_branch_header_duplicate", record)
        }
        const match = /^\+(\d+) -(\d+)$/.exec(header.slice("branch.ab ".length))
        if (!match) throw new CodevalancheGitReadModelError("status_branch_header_invalid", record)
        ahead = Number(match[1])
        behind = Number(match[2])
        sawAbHeader = true
        continue
      }
      if (header.startsWith("stash ")) {
        if (stashEntries !== null) {
          throw new CodevalancheGitReadModelError("status_branch_header_duplicate", record)
        }
        const value = header.slice("stash ".length)
        if (!/^\d+$/.test(value)) {
          throw new CodevalancheGitReadModelError("status_branch_header_invalid", record)
        }
        stashEntries = Number(value)
        continue
      }
      // Refusing an unknown header is deliberate. Silently dropping it would
      // let a future Git tell Codevalanche something about the branch that the read
      // model then reports as absent.
      throw new CodevalancheGitReadModelError("status_header_unrecognized", record)
    }

    sawEntry = true
    if (record.startsWith("1 ")) {
      entries.push(parseOrdinaryEntry(record, framing))
      continue
    }
    if (record.startsWith("2 ")) {
      const parsed = parseRenameEntry(record, framing, records, index)
      entries.push(parsed.entry)
      index = parsed.nextIndex
      continue
    }
    if (record.startsWith("u ")) {
      entries.push(parseUnmergedEntry(record, framing))
      continue
    }
    if (record.startsWith("? ")) {
      entries.push(parseBarePathEntry("untracked", record.slice(2), framing, record))
      continue
    }
    if (record.startsWith("! ")) {
      entries.push(parseBarePathEntry("ignored", record.slice(2), framing, record))
      continue
    }
    throw new CodevalancheGitReadModelError("status_entry_unrecognized", record)
  }

  if (headOid === undefined || headBranch === undefined) {
    throw new CodevalancheGitReadModelError(
      "status_branch_header_missing",
      headOid === undefined ? "branch.oid" : "branch.head",
    )
  }
  if (sawAbHeader && upstream === null) {
    throw new CodevalancheGitReadModelError("status_branch_ab_without_upstream", "branch.ab")
  }

  const tracked = entries.filter((entry) =>
    entry.kind === "ordinary" || entry.kind === "renamed" || entry.kind === "copied")
  const staged = tracked.filter((entry) => entry.indexStatus !== ".")
  const unstaged = tracked.filter((entry) => entry.worktreeStatus !== ".")
  const untracked = entries.filter((entry) => entry.kind === "untracked")
  const conflicted = entries.filter((entry) => entry.kind === "unmerged")
  const ignored = entries.filter((entry) => entry.kind === "ignored")

  return {
    branch: {
      headOid,
      headBranch,
      detached: headBranch === null,
      upstream,
      ahead,
      behind,
      stashEntries,
    },
    entries,
    staged,
    unstaged,
    untracked,
    conflicted,
    ignored,
    clean: staged.length === 0
      && unstaged.length === 0
      && untracked.length === 0
      && conflicted.length === 0,
  }
}

/**
 * Decodes a Git C-quoted path. Returns `null` when the quoting is malformed,
 * which the callers turn into a typed refusal rather than a best-effort string.
 *
 * Git quotes bytes, not code points: `\303\251` is one two-byte UTF-8 sequence,
 * so octal escapes are collected as bytes and decoded once at the end.
 */
export function decodeCodevalancheGitQuotedPath(value: string): string | null {
  if (!value.startsWith('"')) return value.includes('"') ? null : value
  if (value.length < 2 || !value.endsWith('"')) return null

  const simpleEscapes: Readonly<Record<string, number>> = {
    a: 0x07,
    b: 0x08,
    t: 0x09,
    n: 0x0a,
    v: 0x0b,
    f: 0x0c,
    r: 0x0d,
    '"': 0x22,
    "\\": 0x5c,
  }
  const encoder = new TextEncoder()
  const bytes: number[] = []
  const body = value.slice(1, -1)

  for (let index = 0; index < body.length;) {
    const character = body[index] as string
    if (character !== "\\") {
      // An unescaped quote inside the body means the closing quote was not the
      // last character, so the token was never a single quoted path.
      if (character === '"') return null
      const codePoint = body.codePointAt(index)
      if (codePoint === undefined) return null
      bytes.push(...encoder.encode(String.fromCodePoint(codePoint)))
      index += codePoint > 0xffff ? 2 : 1
      continue
    }
    const escaped = body[index + 1]
    if (escaped === undefined) return null
    if (Object.hasOwn(simpleEscapes, escaped)) {
      bytes.push(simpleEscapes[escaped] as number)
      index += 2
      continue
    }
    const octal = body.slice(index + 1, index + 4)
    if (!/^[0-3][0-7][0-7]$/.test(octal)) return null
    bytes.push(Number.parseInt(octal, 8))
    index += 4
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes))
  } catch {
    return null
  }
}

function splitStatusRecords(raw: string, framing: CodevalancheGitStatusFraming): string[] {
  if (framing === "nul") return raw.split("\0")
  // CRLF is what a captured-on-Windows fixture carries; a bare CR inside a path
  // is impossible here because Git C-quotes control characters in line framing.
  return raw.split(/\r?\n/)
}

function decodePathField(
  value: string,
  framing: CodevalancheGitStatusFraming,
  record: string,
): string {
  if (!value) throw new CodevalancheGitReadModelError("status_path_empty", record)
  // `-z` output is never quoted: a leading double quote there is a real
  // character in a real filename, and decoding it would corrupt the path.
  if (framing === "nul") return value
  const decoded = decodeCodevalancheGitQuotedPath(value)
  if (decoded === null) throw new CodevalancheGitReadModelError("status_path_quote_invalid", record)
  if (!decoded) throw new CodevalancheGitReadModelError("status_path_empty", record)
  return decoded
}

function splitFixedFields(record: string, count: number): { fields: string[]; rest: string } {
  const fields: string[] = []
  let cursor = 0
  for (let index = 0; index < count; index += 1) {
    const separator = record.indexOf(" ", cursor)
    if (separator < 0) throw new CodevalancheGitReadModelError("status_entry_invalid", record)
    fields.push(record.slice(cursor, separator))
    cursor = separator + 1
  }
  return { fields, rest: record.slice(cursor) }
}

function assertStatusColumns(xy: string, record: string): { index: string; worktree: string } {
  if (xy.length !== 2) throw new CodevalancheGitReadModelError("status_entry_invalid", record)
  const indexStatus = xy[0] as string
  const worktreeStatus = xy[1] as string
  if (!STATUS_COLUMN_RE.test(indexStatus) || !STATUS_COLUMN_RE.test(worktreeStatus)) {
    throw new CodevalancheGitReadModelError("status_entry_invalid", record)
  }
  return { index: indexStatus, worktree: worktreeStatus }
}

function assertField(pattern: RegExp, value: string, record: string): string {
  if (!pattern.test(value)) throw new CodevalancheGitReadModelError("status_entry_invalid", record)
  return value
}

function parseOrdinaryEntry(
  record: string,
  framing: CodevalancheGitStatusFraming,
): CodevalancheGitStatusEntry {
  // "1" <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
  const { fields, rest } = splitFixedFields(record, 8)
  const columns = assertStatusColumns(fields[1] as string, record)
  return {
    kind: "ordinary",
    path: decodePathField(rest, framing, record),
    originPath: null,
    similarityScore: null,
    indexStatus: columns.index,
    worktreeStatus: columns.worktree,
    submodule: assertField(SUBMODULE_RE, fields[2] as string, record),
    headMode: assertField(MODE_RE, fields[3] as string, record),
    indexMode: assertField(MODE_RE, fields[4] as string, record),
    worktreeMode: assertField(MODE_RE, fields[5] as string, record),
    headOid: assertField(OID_RE, fields[6] as string, record),
    indexOid: assertField(OID_RE, fields[7] as string, record),
    stageModes: null,
    stageOids: null,
  }
}

function parseRenameEntry(
  record: string,
  framing: CodevalancheGitStatusFraming,
  records: readonly string[],
  recordIndex: number,
): { entry: CodevalancheGitStatusEntry; nextIndex: number } {
  // "2" <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path><sep><origPath>
  const { fields, rest } = splitFixedFields(record, 9)
  const columns = assertStatusColumns(fields[1] as string, record)
  const scoreField = fields[8] as string
  const scoreMatch = /^([RC])(\d{1,3})$/.exec(scoreField)
  if (!scoreMatch) throw new CodevalancheGitReadModelError("status_entry_invalid", record)
  const similarityScore = Number(scoreMatch[2])
  if (similarityScore > 100) throw new CodevalancheGitReadModelError("status_entry_invalid", record)

  let pathField: string
  let originField: string
  let nextIndex = recordIndex
  if (framing === "nul") {
    // In `-z` the origin path is its own NUL-terminated record. A missing one
    // is a truncated stream, never an entry without a source.
    const origin = records[recordIndex + 1]
    if (origin === undefined || origin.length === 0) {
      throw new CodevalancheGitReadModelError("status_rename_origin_missing", record)
    }
    pathField = rest
    originField = origin
    nextIndex = recordIndex + 1
  } else {
    const tab = rest.indexOf("\t")
    if (tab < 0) throw new CodevalancheGitReadModelError("status_rename_origin_missing", record)
    pathField = rest.slice(0, tab)
    originField = rest.slice(tab + 1)
  }

  return {
    entry: {
      kind: scoreMatch[1] === "R" ? "renamed" : "copied",
      path: decodePathField(pathField, framing, record),
      originPath: decodePathField(originField, framing, record),
      similarityScore,
      indexStatus: columns.index,
      worktreeStatus: columns.worktree,
      submodule: assertField(SUBMODULE_RE, fields[2] as string, record),
      headMode: assertField(MODE_RE, fields[3] as string, record),
      indexMode: assertField(MODE_RE, fields[4] as string, record),
      worktreeMode: assertField(MODE_RE, fields[5] as string, record),
      headOid: assertField(OID_RE, fields[6] as string, record),
      indexOid: assertField(OID_RE, fields[7] as string, record),
      stageModes: null,
      stageOids: null,
    },
    nextIndex,
  }
}

function parseUnmergedEntry(
  record: string,
  framing: CodevalancheGitStatusFraming,
): CodevalancheGitStatusEntry {
  // "u" <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
  const { fields, rest } = splitFixedFields(record, 10)
  const columns = assertStatusColumns(fields[1] as string, record)
  return {
    kind: "unmerged",
    path: decodePathField(rest, framing, record),
    originPath: null,
    similarityScore: null,
    indexStatus: columns.index,
    worktreeStatus: columns.worktree,
    submodule: assertField(SUBMODULE_RE, fields[2] as string, record),
    headMode: null,
    indexMode: null,
    worktreeMode: assertField(MODE_RE, fields[6] as string, record),
    headOid: null,
    indexOid: null,
    stageModes: [
      assertField(MODE_RE, fields[3] as string, record),
      assertField(MODE_RE, fields[4] as string, record),
      assertField(MODE_RE, fields[5] as string, record),
    ],
    stageOids: [
      assertField(OID_RE, fields[7] as string, record),
      assertField(OID_RE, fields[8] as string, record),
      assertField(OID_RE, fields[9] as string, record),
    ],
  }
}

function parseBarePathEntry(
  kind: "untracked" | "ignored",
  pathField: string,
  framing: CodevalancheGitStatusFraming,
  record: string,
): CodevalancheGitStatusEntry {
  return {
    kind,
    path: decodePathField(pathField, framing, record),
    originPath: null,
    similarityScore: null,
    indexStatus: ".",
    worktreeStatus: kind === "untracked" ? "?" : "!",
    submodule: null,
    headMode: null,
    indexMode: null,
    worktreeMode: null,
    headOid: null,
    indexOid: null,
    stageModes: null,
    stageOids: null,
  }
}
