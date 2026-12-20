/**
 * Unified-diff hunks for ONE file, as `git diff -- <path>` prints them.
 *
 * Pure text: no I/O, no process. The same parser serves the Changes panel
 * (which decides what hunk controls to draw) and the server (which decides
 * which bytes `git apply` receives), so the two can never disagree about where
 * hunk 3 starts.
 *
 * Lines are split on `\n` only. A diff of a CRLF file carries `\r` at the end
 * of its content lines, and those bytes are part of the patch: normalizing
 * them away would produce a hunk Git refuses to apply.
 */

export type CodevalancheGitPatchHunk = {
  /** Zero-based position within the file's patch. Stable for one patch text. */
  readonly index: number
  /** The `@@ -a,b +c,d @@ context` line, verbatim. */
  readonly header: string
  readonly oldStart: number
  readonly oldCount: number
  readonly newStart: number
  readonly newCount: number
  /** Every line of the hunk after the header, verbatim (including `\ No newline`). */
  readonly lines: readonly string[]
  readonly added: number
  readonly deleted: number
}

export type CodevalancheGitFilePatch = {
  /** The lines before the first hunk: `diff --git`, `index`, `---`, `+++`, rename/mode lines. */
  readonly headerLines: readonly string[]
  readonly hunks: readonly CodevalancheGitPatchHunk[]
  /** True when Git printed a binary patch or "Binary files differ": no hunks to pick. */
  readonly binary: boolean
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export function parseCodevalancheGitFilePatch(patch: string): CodevalancheGitFilePatch {
  const lines = patch.split("\n")
  // A trailing "\n" yields one empty final element that is not a line.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  const headerLines: string[] = []
  const hunks: CodevalancheGitPatchHunk[] = []
  let binary = false
  let sawFileHeader = false
  let current: {
    header: string
    oldStart: number
    oldCount: number
    newStart: number
    newCount: number
    lines: string[]
    added: number
    deleted: number
  } | null = null

  const flush = () => {
    if (!current) return
    hunks.push({ index: hunks.length, ...current, lines: [...current.lines] })
    current = null
  }

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      // A type change can have two sections for the same path. This model
      // cannot bind hunks to separate file headers, so require a whole-file
      // action instead of offering only the deletion half of a replacement.
      if (sawFileHeader) return { headerLines, hunks: [], binary }
      sawFileHeader = true
    }
    const match = line.match(HUNK_HEADER_RE)
    if (match) {
      flush()
      current = {
        header: line,
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
        added: 0,
        deleted: 0,
      }
      continue
    }
    if (!current) {
      if (line.startsWith("Binary files ") || line === "GIT binary patch") binary = true
      headerLines.push(line)
      continue
    }
    current.lines.push(line)
    if (line.startsWith("+")) current.added += 1
    else if (line.startsWith("-")) current.deleted += 1
  }
  flush()
  return { headerLines, hunks, binary }
}

/**
 * A patch containing exactly the chosen hunks, ready for `git apply`.
 *
 * The file header is reproduced verbatim (Git needs the `---`/`+++` pair and
 * honours `index` and mode lines), then each chosen hunk in its original
 * order. Hunk line numbers are NOT rewritten: Git applies hunks by context and
 * tolerates offsets, and rewriting them is how `git add -p` implementations
 * grow bugs. Output always ends with a newline.
 */
export function buildCodevalancheGitHunkPatch(input: {
  readonly patch: CodevalancheGitFilePatch
  readonly hunkIndexes: readonly number[]
}): string {
  const chosen = [...new Set(input.hunkIndexes)]
    .sort((left, right) => left - right)
    .map((index) => input.patch.hunks[index])
    .filter((hunk): hunk is CodevalancheGitPatchHunk => hunk !== undefined)
  if (chosen.length === 0) throw new Error("codevalanche_git_hunk_selection_empty")
  const out: string[] = [...input.patch.headerLines]
  for (const hunk of chosen) {
    out.push(hunk.header)
    for (const line of hunk.lines) out.push(line)
  }
  return `${out.join("\n")}\n`
}

/**
 * Finds the hunk a client asked for and proves it is the one the client saw:
 * the index must exist and the header must match verbatim. A patch that moved
 * underneath the panel fails this check instead of applying a neighbour.
 */
export function selectCodevalancheGitHunk(input: {
  readonly patch: CodevalancheGitFilePatch
  readonly hunkIndex: number
  readonly hunkHeader: string
}): CodevalancheGitPatchHunk | null {
  if (!Number.isInteger(input.hunkIndex) || input.hunkIndex < 0) return null
  const hunk = input.patch.hunks[input.hunkIndex]
  if (!hunk || hunk.header !== input.hunkHeader) return null
  return hunk
}

