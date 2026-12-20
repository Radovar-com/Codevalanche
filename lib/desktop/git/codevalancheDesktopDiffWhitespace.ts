/**
 * Codevalanche — one definition of "ignore whitespace changes", shared by both
 * diff engines.
 *
 * Codevalanche produces diffs two ways, and BOTH have to obey the setting or the
 * same file would read differently depending on which surface opened it:
 *
 *   1. `workspaceDiffReadModel.ts` — the in-process LCS engine behind the
 *      review/compare read model. It uses `codevalancheDiffWhitespaceKey` as the
 *      line-equality key, so whitespace-only differences never become add/remove
 *      pairs in the first place. Not a renderer filter: the hunks themselves
 *      never contain them.
 *   2. `git diff` — the Source Control patch. It gets
 *      `--ignore-space-change`, whose behaviour the key below deliberately
 *      mirrors (trailing whitespace ignored, runs of whitespace treated as
 *      equal, a line that is only whitespace equal to an empty one).
 *
 * WHAT IT IS NOT. Not `--ignore-all-space`: `a+b` and `a + b` are a real edit
 * in most languages, and a diff that hides it is lying about code. Not
 * `--ignore-blank-lines` either — an added blank line is a change to the file's
 * shape and stays visible.
 */

/**
 * The equality key for one line under "ignore whitespace changes".
 *
 * Collapse every run of whitespace to a single space, then trim. Two lines with
 * the same key are treated as unchanged; two lines with different keys are a
 * real edit and stay in the diff.
 */
export function codevalancheDiffWhitespaceKey(line: string): string {
  return line.replace(/\s+/g, " ").trim()
}

/**
 * The `git diff` flags that match the key above.
 *
 * Exported (and pinned by a test) rather than spelled inline at the call site,
 * so the two engines cannot drift into disagreeing about what "whitespace" is.
 *
 * NOTE for anyone reaching for these elsewhere: a patch produced with them
 * cannot be fed back to `git apply`. Source Control only ever DISPLAYS this
 * patch — staging goes through `git add -- <paths>` — so that is safe here and
 * would not be safe in an apply path.
 */
export const CODEVALANCHE_GIT_IGNORE_WHITESPACE_ARGS: readonly string[] = ["--ignore-space-change"]

export type CodevalancheDiffWhitespaceOverride = "on" | "off" | null

export type CodevalancheDiffWhitespaceResolution = {
  /** What the diff engine is actually being asked to do. */
  readonly ignoreWhitespace: boolean
  /** Where that answer came from. */
  readonly source: "default" | "override"
  /** The persisted global default, echoed so a surface can show both. */
  readonly persistedDefault: boolean
}

/**
 * Resolves the effective value for ONE diff.
 *
 * The override is per-diff and transient by construction: this function reads
 * the persisted default and never writes it, and there is no code path from an
 * override back into the settings authority. That is the whole contract behind
 * "a visible per-diff override that does not silently change the global
 * default".
 */
export function resolveCodevalancheDiffIgnoreWhitespace(input: {
  readonly persistedDefault: boolean
  readonly override?: CodevalancheDiffWhitespaceOverride
}): CodevalancheDiffWhitespaceResolution {
  const override = input.override ?? null
  if (override === null) {
    return {
      ignoreWhitespace: input.persistedDefault,
      source: "default",
      persistedDefault: input.persistedDefault,
    }
  }
  return {
    ignoreWhitespace: override === "on",
    source: "override",
    persistedDefault: input.persistedDefault,
  }
}

/**
 * Parses the per-diff override off a request.
 *
 * `"1"`/`"0"` only. An absent or unrecognised parameter is NOT an override — it
 * means "use whatever the user configured", which is the difference between a
 * malformed link showing the default and a malformed link silently turning the
 * feature on.
 */
export function readCodevalancheDiffWhitespaceOverrideParam(
  value: string | null | undefined,
): CodevalancheDiffWhitespaceOverride {
  if (value === "1") return "on"
  if (value === "0") return "off"
  return null
}

export type CodevalancheDiffWhitespaceControl = {
  readonly label: string
  readonly pressed: boolean
  /** The `ignoreWhitespace` query value that flips this diff, as a string. */
  readonly nextOverrideParam: "1" | "0"
  /** Present only while an override is in force, so the user can see it is temporary. */
  readonly overrideNotice: string | null
}

/**
 * The per-diff control's state.
 *
 * The notice is the honest half: an override changes THIS diff and nothing
 * else, and the user is told so on the surface where they made it rather than
 * being left to wonder whether they just changed a global preference.
 */
export function buildCodevalancheDiffWhitespaceControl(
  resolution: CodevalancheDiffWhitespaceResolution,
): CodevalancheDiffWhitespaceControl {
  return {
    label: "Ignore whitespace",
    pressed: resolution.ignoreWhitespace,
    nextOverrideParam: resolution.ignoreWhitespace ? "0" : "1",
    overrideNotice: resolution.source === "override"
      ? resolution.ignoreWhitespace
        ? "Ignoring whitespace for this diff only. The saved default stays "
          + `${resolution.persistedDefault ? "on" : "off"}.`
        : "Showing whitespace for this diff only. The saved default stays "
          + `${resolution.persistedDefault ? "on" : "off"}.`
      : null,
  }
}
