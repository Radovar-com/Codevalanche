/**
 * The `git diff` flags behind "ignore whitespace changes".
 *
 * Exported (and pinned by a test) rather than spelled inline at the call site:
 * the engine's compare (`codevalanche-projects`) ignores the same differences.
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
