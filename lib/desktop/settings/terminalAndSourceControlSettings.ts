import type { CodevalancheDesktopShellKind } from "../codevalancheDesktopTerminalTypes.ts"
import { CODEVALANCHE_DESKTOP_SHELLS } from "../platform/terminal.ts"

/**
 * The shell a NEW interactive terminal session should launch.
 *
 * `"auto"` means "let Codevalanche pick the best shell it can actually see on
 * this machine". A concrete value may only ever be one of the shells the
 * interactive PTY authority governs
 * (desktop/src-tauri/src/commands/authorities/pty_plan.rs);
 * anything else normalizes back to `"auto"` rather than being carried forward
 * as a request the host would refuse at spawn time.
 */
export type CodevalancheDesktopIntegratedShellPreference = "auto" | CodevalancheDesktopShellKind

/**
 * Terminal preferences.
 *
 * The terminal has one home, the side panel (owner, 12 Oct 2026), so there is
 * no location to choose; a stored `defaultLocation` from an older build is
 * dropped on read. The shell describes what happens NEXT and is never applied
 * to a session that already exists: an open terminal is a live process the
 * user is looking at, and restarting it under a different shell because a
 * preference changed would destroy work with no way to undo it.
 */
export type CodevalancheDesktopTerminalSettings = {
  /** Which shell the next interactive session launches. */
  readonly integratedShell: CodevalancheDesktopIntegratedShellPreference
} & CodevalancheDesktopTerminalDisplaySettings

/** The cursor shapes the terminal's ⋮ menu offers (xterm's own three). */
export type CodevalancheDesktopTerminalCursorStyle = "block" | "bar" | "underline"
export const CODEVALANCHE_DESKTOP_TERMINAL_CURSOR_STYLES:
  readonly CodevalancheDesktopTerminalCursorStyle[] = ["block", "bar", "underline"]

/** How many lines each terminal keeps above the screen; the ⋮ menu offers these. */
export const CODEVALANCHE_DESKTOP_TERMINAL_SCROLLBACK_LINES = [1_000, 5_000, 10_000, 50_000] as const
export type CodevalancheDesktopTerminalScrollbackLines = (typeof CODEVALANCHE_DESKTOP_TERMINAL_SCROLLBACK_LINES)[number]

/**
 * How every open terminal looks and behaves (owner, 14 Oct 2026: the ⋮ menu
 * of Claude's desktop terminal -- Cursor style, Blink cursor, Copy on select,
 * Scrollback). Unlike the shell, these apply AT ONCE to the terminals already
 * open: changing them restarts nothing, xterm takes them as live options.
 */
export type CodevalancheDesktopTerminalDisplaySettings = {
  readonly cursorStyle: CodevalancheDesktopTerminalCursorStyle
  readonly cursorBlink: boolean
  /** Selecting text copies it to the clipboard. */
  readonly copyOnSelect: boolean
  readonly scrollbackLines: CodevalancheDesktopTerminalScrollbackLines
}

/**
 * Diff and Source Control preferences.
 *
 * `ignoreWhitespaceByDefault` is the GLOBAL default only. Every diff surface
 * may override it for the diff being read, and such an override must never
 * write back here — see `codevalancheDesktopDiffWhitespace.ts`.
 */
export type CodevalancheDesktopDiffSettings = {
  /** OFF by default: a diff shows every byte that changed unless asked otherwise. */
  readonly ignoreWhitespaceByDefault: boolean
}

/** How a pull request is merged when Codevalanche merges it for the user. */
export type CodevalancheDesktopGitMergeMethod = "merge" | "squash" | "rebase"
export const CODEVALANCHE_DESKTOP_GIT_MERGE_METHODS: readonly CodevalancheDesktopGitMergeMethod[] = [
  "merge",
  "squash",
  "rebase",
]

/**
 * Git preferences, modeled on the Codex desktop app's Git settings.
 *
 * These are the APP-WIDE values. Every workspace may override any subset of
 * them (see the native Projects `git_settings.rs`), and the
 * effective value a workflow reads is always `defaults ← app ← workspace`.
 *
 * Nothing here can make a push unsafe: `forcePushWithLease` chooses between a
 * plain push and `--force-with-lease`; there is no setting that produces a
 * bare `--force`, and the sterile Git door refuses one regardless.
 *
 * R2-8: "Review delivery" (inline comments or one detached summary) was saved
 * here and read by nothing — Codevalanche posts no pull request review — so it
 * was removed rather than kept dormant. A value still present in an older
 * settings file is dropped by the normalizer below.
 */
export type CodevalancheDesktopGitSettings = {
  /** Prepended to every branch Codevalanche creates. "" means no prefix. */
  readonly branchPrefix: string
  /** Merge method used when Codevalanche merges a pull request. */
  readonly pullRequestMergeMethod: CodevalancheDesktopGitMergeMethod
  /**
   * ON: every Push (and Commit and Push) is a force push with an explicit
   * lease on the remote tip, refused when the remote has commits the branch
   * never contained. OFF: plain pushes.
   */
  readonly forcePushWithLease: boolean
  /** Pull requests Codevalanche creates start as drafts. */
  readonly createDraftPullRequests: boolean
  /** Watch pull requests Codevalanche opened and start a fix run when checks fail. */
  readonly watchAndFixPullRequests: boolean
  /** With watching on: merge automatically once checks are green and the PR is ready. */
  readonly autoMergeWhenReady: boolean
  /** Free-text instructions given to the fix run a watcher starts. */
  readonly watchInstructions: string
  /** Free-text instructions added to commit-message generation. */
  readonly commitInstructions: string
  /** Free-text instructions added to pull request title and description generation. */
  readonly pullRequestInstructions: string
}

// ---------------------------------------------------------------------------
// Terminal settings defaults & normalization
// ---------------------------------------------------------------------------
/**
 * Auto, because the machine, not a stored guess, decides which shells exist:
 * a file written on a PC that had Git Bash must not keep asking for
 * `bash.exe` after Git is uninstalled.
 */
export function createDefaultCodevalancheDesktopTerminalSettings(): CodevalancheDesktopTerminalSettings {
  return {
    integratedShell: "auto",
    ...createDefaultCodevalancheDesktopTerminalDisplaySettings(),
  }
}

/**
 * As Claude's desktop terminal starts (the owner's reference, 14 Oct 2026):
 * a blinking block cursor, no copy on select and 10,000 lines of scrollback
 * (it was a fixed 5,000).
 */
function createDefaultCodevalancheDesktopTerminalDisplaySettings(): CodevalancheDesktopTerminalDisplaySettings {
  return {
    cursorStyle: "block",
    cursorBlink: true,
    copyOnSelect: false,
    scrollbackLines: 10_000,
  }
}

/**
 * The shells a persisted preference may name.
 *
 * Kept in step with `SUPPORTED_SHELLS` in
 * desktop/src-tauri/src/commands/authorities/pty_plan.rs on purpose, and pinned
 * by tests/codevalanche-desktop-terminal-location-and-shell.test.mts: a
 * preference the interactive host would refuse is worse than no preference,
 * because it turns "open a terminal" into a blocked plan the user cannot
 * explain. WSL is deliberately absent — the PTY authority does not govern it,
 * and `wsl.exe` existing on Windows does not prove a distribution is installed,
 * so offering it would offer a shell that is not really there.
 */
export const CODEVALANCHE_DESKTOP_INTEGRATED_SHELL_PREFERENCES:
  readonly CodevalancheDesktopIntegratedShellPreference[] = ["auto", ...CODEVALANCHE_DESKTOP_SHELLS]

export function isCodevalancheDesktopIntegratedShellPreference(
  value: unknown,
): value is CodevalancheDesktopIntegratedShellPreference {
  return typeof value === "string"
    && (CODEVALANCHE_DESKTOP_INTEGRATED_SHELL_PREFERENCES as readonly string[]).includes(value)
}

/**
 * Accepts a missing, partial, or malformed terminal settings object and returns
 * a fully typed value with defaults applied per field.
 *
 * An unrecognized value falls back to the default rather than refusing the
 * whole settings file: the default is also the safe answer, so a bad value
 * costs the user one re-pick and never costs them their providers.
 */
export function normalizeCodevalancheDesktopTerminalSettings(
  input: unknown,
): CodevalancheDesktopTerminalSettings {
  const defaults = createDefaultCodevalancheDesktopTerminalSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  return {
    integratedShell: isCodevalancheDesktopIntegratedShellPreference(raw.integratedShell)
      ? raw.integratedShell
      : defaults.integratedShell,
    cursorStyle: (CODEVALANCHE_DESKTOP_TERMINAL_CURSOR_STYLES as readonly unknown[]).includes(raw.cursorStyle)
      ? raw.cursorStyle as CodevalancheDesktopTerminalCursorStyle
      : defaults.cursorStyle,
    cursorBlink: typeof raw.cursorBlink === "boolean" ? raw.cursorBlink : defaults.cursorBlink,
    // Strictly `=== true`: a malformed value never starts writing the clipboard.
    copyOnSelect: raw.copyOnSelect === true,
    scrollbackLines: (CODEVALANCHE_DESKTOP_TERMINAL_SCROLLBACK_LINES as readonly unknown[]).includes(raw.scrollbackLines)
      ? raw.scrollbackLines as CodevalancheDesktopTerminalScrollbackLines
      : defaults.scrollbackLines,
  }
}

// ---------------------------------------------------------------------------
// Diff settings defaults & normalization
// ---------------------------------------------------------------------------
/**
 * OFF.
 *
 * A diff that silently hides real bytes is a diff a reviewer cannot trust, so
 * hiding whitespace has to be something the user asked for — either once, per
 * diff, or permanently here.
 */
export function createDefaultCodevalancheDesktopDiffSettings(): CodevalancheDesktopDiffSettings {
  return { ignoreWhitespaceByDefault: false }
}

export function normalizeCodevalancheDesktopDiffSettings(input: unknown): CodevalancheDesktopDiffSettings {
  const defaults = createDefaultCodevalancheDesktopDiffSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  return {
    // Strictly `=== true`: a malformed value can never turn hiding ON.
    ignoreWhitespaceByDefault: raw.ignoreWhitespaceByDefault === true,
  }
}

// ---------------------------------------------------------------------------
// Git settings defaults & normalization
// ---------------------------------------------------------------------------
/** Instructions are prompt material; a bounded size keeps them out of the model's way. */
export const CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS = 4_000
/** A branch prefix is a ref segment; Git's own rules apply, plus a length cap. */
export const CODEVALANCHE_DESKTOP_GIT_BRANCH_PREFIX_MAX_CHARS = 64

/**
 * New PRs start in reviewable draft mode. Publishing, history rewrites,
 * paid fixes and merging still require deliberate choices.
 */
export function createDefaultCodevalancheDesktopGitSettings(): CodevalancheDesktopGitSettings {
  return {
    branchPrefix: "",
    pullRequestMergeMethod: "merge",
    forcePushWithLease: false,
    createDraftPullRequests: true,
    watchAndFixPullRequests: false,
    autoMergeWhenReady: false,
    watchInstructions: "",
    commitInstructions: "",
    pullRequestInstructions: "",
  }
}

/**
 * A branch prefix as Git will accept it inside a ref: no leading dash, no
 * control characters, none of the characters `check-ref-format` refuses, and
 * no `..`. Anything else normalizes to "" (no prefix) rather than to a value
 * that would make every branch creation fail.
 */
export function normalizeCodevalancheDesktopGitBranchPrefix(input: unknown): string {
  if (typeof input !== "string") return ""
  const value = input.trim()
  if (
    value.length === 0
    || value.length > CODEVALANCHE_DESKTOP_GIT_BRANCH_PREFIX_MAX_CHARS
    || value.startsWith("-")
    || value.startsWith("/")
    || value.includes("..")
    || value.includes("//")
    || value.includes("@{")
    || value.endsWith(".lock")
    || /[\0-\x20\x7f~^:?*[\\]/.test(value)
    || value.split("/").some((segment) => segment.startsWith(".") || segment.endsWith(".lock"))
  ) return ""
  return value
}

function normalizeCodevalancheDesktopGitInstructions(input: unknown): string {
  if (typeof input !== "string") return ""
  return input.replace(/\0/g, "").slice(0, CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS)
}

export function normalizeCodevalancheDesktopGitSettings(input: unknown): CodevalancheDesktopGitSettings {
  const defaults = createDefaultCodevalancheDesktopGitSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  return {
    branchPrefix: normalizeCodevalancheDesktopGitBranchPrefix(raw.branchPrefix),
    pullRequestMergeMethod: CODEVALANCHE_DESKTOP_GIT_MERGE_METHODS.includes(
      raw.pullRequestMergeMethod as CodevalancheDesktopGitMergeMethod,
    )
      ? raw.pullRequestMergeMethod as CodevalancheDesktopGitMergeMethod
      : defaults.pullRequestMergeMethod,
    // Strictly `=== true` for every switch: a malformed value never turns one ON.
    forcePushWithLease: raw.forcePushWithLease === true,
    createDraftPullRequests: raw.createDraftPullRequests === true,
    watchAndFixPullRequests: raw.watchAndFixPullRequests === true,
    autoMergeWhenReady: raw.autoMergeWhenReady === true,
    watchInstructions: normalizeCodevalancheDesktopGitInstructions(raw.watchInstructions),
    commitInstructions: normalizeCodevalancheDesktopGitInstructions(raw.commitInstructions),
    pullRequestInstructions: normalizeCodevalancheDesktopGitInstructions(raw.pullRequestInstructions),
  }
}
