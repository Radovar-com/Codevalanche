import { runCodevalancheSterileGit } from "./codevalancheSterileGit.ts"
import {
  CodevalancheGitReadModelError,
  decodeCodevalancheGitQuotedPath,
  type CodevalancheGitStatusFraming,
} from "./gitStatusPorcelainV2.ts"

/**
 * `git diff --numstat` read model (V-226).
 *
 * Numstat is the repository's established diff-path oracle: an earlier wave
 * pinned `git apply --numstat -z` as the authority on which paths a diff
 * writes (`tests/codevalanche-desktop-agent-api-runtime.test.mts`, "the desktop diff
 * path gate never sees fewer files than git apply writes"). That test splits on
 * NUL and takes everything after the two count fields as the path. This parser
 * keeps that idiom and adds what a read model needs on top of it: typed counts,
 * binary entries, renames, and a refusal instead of a shrug.
 *
 * Framing matters more here than anywhere else in this vertical. In `-z` a
 * rename is unambiguous — an empty path field followed by two NUL-terminated
 * records. In line framing Git writes `old => new`, with optional brace
 * compression (`dir/{a => b}/f`), and a filename may legally contain the
 * literal ` => `. That ambiguity is unresolvable, so line framing refuses
 * renames rather than guessing which half of the arrow is the source.
 */

export type CodevalancheGitDiffFileTotal = {
  readonly path: string
  /** Rename/copy source, `-z` framing only. `null` otherwise. */
  readonly originPath: string | null
  /** `null` for a binary file, where Git reports `-` and counts no lines. */
  readonly added: number | null
  readonly deleted: number | null
  readonly binary: boolean
}

export type CodevalancheGitDiffTotals = {
  readonly files: readonly CodevalancheGitDiffFileTotal[]
  readonly filesChanged: number
  /** Aggregates count text files only; binary entries have no line counts. */
  readonly linesAdded: number
  readonly linesDeleted: number
  readonly binaryFiles: number
  readonly renamedFiles: number
}

export const CODEVALANCHE_GIT_NUMSTAT_ARGS: readonly string[] = Object.freeze([
  "diff",
  "--numstat",
  "-z",
])

/** The staged half of the same read: `--cached` inserted after the subcommand. */
const CODEVALANCHE_GIT_NUMSTAT_CACHED_ARGS: readonly string[] = Object.freeze([
  "diff",
  "--cached",
  "--numstat",
  "-z",
])

/**
 * Reads real per-file totals for one repository through the sterile door.
 *
 * `-z` is not optional here: it is the only framing in which a rename is
 * unambiguous, and the parser refuses renames under line framing rather than
 * guessing. A non-zero exit is a typed refusal, never an empty total — "no
 * files changed" and "the command failed" must not render the same.
 */
export async function readCodevalancheGitDiffTotals(input: {
  readonly repositoryPath: string
  readonly staged: boolean
  readonly timeoutMs?: number
  readonly maxBuffer?: number
}): Promise<CodevalancheGitDiffTotals> {
  const args = input.staged ? CODEVALANCHE_GIT_NUMSTAT_CACHED_ARGS : CODEVALANCHE_GIT_NUMSTAT_ARGS
  const result = await runCodevalancheSterileGit([...args], {
    cwd: input.repositoryPath,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.maxBuffer === undefined ? {} : { maxBuffer: input.maxBuffer }),
  })
  if (result.exitCode !== 0) {
    throw new CodevalancheGitReadModelError(
      "numstat_command_failed",
      `git ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim() || "no output"}`,
    )
  }
  return parseCodevalancheGitDiffNumstat(result.stdout, { framing: "nul" })
}

const COUNT_RE = /^(?:0|[1-9]\d*)$/
const RENAME_ARROW = " => "

export function parseCodevalancheGitDiffNumstat(
  raw: string,
  options: { readonly framing: CodevalancheGitStatusFraming },
): CodevalancheGitDiffTotals {
  const framing = options.framing
  if (framing !== "nul" && framing !== "line") {
    throw new CodevalancheGitReadModelError("numstat_framing_invalid", String(framing))
  }
  const records = framing === "nul"
    ? parseNulFramedNumstat(raw)
    : parseLineFramedNumstat(raw)
  // An unresolved path emits a zero-count unmerged marker followed by its
  // worktree diff. The latter is the per-file total, not a second changed file.
  const files = [...new Map(records.map((file) => [file.path, file])).values()]

  let linesAdded = 0
  let linesDeleted = 0
  let binaryFiles = 0
  let renamedFiles = 0
  for (const file of files) {
    if (file.binary) binaryFiles += 1
    else {
      linesAdded += file.added ?? 0
      linesDeleted += file.deleted ?? 0
    }
    if (file.originPath !== null) renamedFiles += 1
  }
  return {
    files,
    filesChanged: files.length,
    linesAdded,
    linesDeleted,
    binaryFiles,
    renamedFiles,
  }
}

function parseNulFramedNumstat(raw: string): readonly CodevalancheGitDiffFileTotal[] {
  const records = raw.split("\0")
  const files: CodevalancheGitDiffFileTotal[] = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] as string
    if (record.length === 0) continue

    const firstTab = record.indexOf("\t")
    const secondTab = firstTab < 0 ? -1 : record.indexOf("\t", firstTab + 1)
    if (firstTab < 0 || secondTab < 0) {
      throw new CodevalancheGitReadModelError("numstat_record_invalid", record)
    }
    const counts = readCounts(record.slice(0, firstTab), record.slice(firstTab + 1, secondTab), record)
    const inlinePath = record.slice(secondTab + 1)

    if (inlinePath.length > 0) {
      // `-z` never C-quotes, so a leading quote here belongs to the filename.
      files.push({ path: inlinePath, originPath: null, ...counts })
      continue
    }
    // Empty inline path is Git's rename form: the next two records are the
    // source and destination, in that order.
    const origin = records[index + 1]
    const destination = records[index + 2]
    if (!origin || !destination) {
      throw new CodevalancheGitReadModelError("numstat_rename_origin_missing", record)
    }
    files.push({ path: destination, originPath: origin, ...counts })
    index += 2
  }
  return files
}

function parseLineFramedNumstat(raw: string): readonly CodevalancheGitDiffFileTotal[] {
  const files: CodevalancheGitDiffFileTotal[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line === "") continue
    const firstTab = line.indexOf("\t")
    const secondTab = firstTab < 0 ? -1 : line.indexOf("\t", firstTab + 1)
    if (firstTab < 0 || secondTab < 0) {
      throw new CodevalancheGitReadModelError("numstat_record_invalid", line)
    }
    const counts = readCounts(line.slice(0, firstTab), line.slice(firstTab + 1, secondTab), line)
    const rawPath = line.slice(secondTab + 1)
    if (!rawPath) throw new CodevalancheGitReadModelError("numstat_record_invalid", line)

    const decoded = decodeCodevalancheGitQuotedPath(rawPath)
    if (decoded === null || decoded === "") {
      throw new CodevalancheGitReadModelError("numstat_record_invalid", line)
    }
    if (decoded.includes(RENAME_ARROW)) {
      throw new CodevalancheGitReadModelError("numstat_rename_requires_nul_framing", line)
    }
    files.push({ path: decoded, originPath: null, ...counts })
  }
  return files
}

function readCounts(
  addedField: string,
  deletedField: string,
  record: string,
): { added: number | null; deleted: number | null; binary: boolean } {
  if (addedField === "-" && deletedField === "-") {
    return { added: null, deleted: null, binary: true }
  }
  // A half-binary record ("-\t3\t") is not something Git emits; treating it as
  // text would invent a count and treating it as binary would drop one.
  if (!COUNT_RE.test(addedField) || !COUNT_RE.test(deletedField)) {
    throw new CodevalancheGitReadModelError("numstat_counts_invalid", record)
  }
  return { added: Number(addedField), deleted: Number(deletedField), binary: false }
}

