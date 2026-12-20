/**
 * A factual receipt when successful harness write events are not reflected in
 * the observed project. Prompt and answer wording never decide the receipt.
 * Legacy sentence keys remain readable for already persisted conversations.
 */

import type {
  CodevalancheAgentExternalAgentEmptiedFile,
  CodevalancheAgentExternalAgentWorkspaceWriteSafety,
} from "../agent/codevalancheAgentExternalAgentRun.ts"
import { formatCodevalancheRunStatusCopy } from "../localization/codevalancheRunStatusCopy.ts"

/**
 * Verbs that ask for a change to the workspace, English and Romanian — the two
 * languages the app ships copy in. Matched on whole words, so "prefix" is not
 * "fix" and "adaugare" is not "adauga".
 */
const EDIT_INTENT_VERBS = [
  "write",
  "rewrite",
  "edit",
  "fix",
  "repair",
  "add",
  "create",
  "make",
  "implement",
  "update",
  "change",
  "modify",
  "refactor",
  "rename",
  "remove",
  "delete",
  "replace",
  "scrie",
  "rescrie",
  "modifica",
  "repara",
  "adauga",
  "creeaza",
  "implementeaza",
  "sterge",
  "schimba",
  "inlocuieste",
] as const

/** One word of a prompt, same inflections as before: fix, fixes, fixed, fixing. */
const EDIT_VERB_TOKEN = new RegExp(`^(?:${EDIT_INTENT_VERBS.join("|")})(?:s|es|ed|ing)?$`, "u")

/**
 * Q84: words that negate the edit verb after them — "do not change", "don't
 * edit", "never delete", "without modifying", "no need to change", "nu
 * modifica", "fără a schimba". A word ending in "n't" is one too.
 */
const NEGATION_CUES: ReadonlySet<string> = new Set([
  "not", "no", "never", "without", "dont", "doesnt", "didnt", "cannot", "cant", "wont",
  "shouldnt", "mustnt", "neither", "nor", "avoid",
  "nu", "fara", "niciodata", "nici", "evita",
])

/**
 * Words after which a negation no longer reaches: "don't worry about the
 * tests, JUST fix the build" still asks for a fix.
 */
const NEGATION_SCOPE_BREAKERS: ReadonlySet<string> = new Set([
  "but", "just", "only", "instead", "then", "however", "except", "rather", "so",
  "dar", "ci", "doar", "numai", "apoi", "insa", "totusi",
])

/** Words that end a negated object: "make NO changes", "change NOTHING". */
const NEGATED_OBJECTS: ReadonlySet<string> = new Set(["no", "nothing", "none", "nimic"])

/**
 * A sentence that ends in "?" and opens with one of these asks ABOUT an edit
 * ("how do I add…?", "should I rename…?"). "Can you / could you add…?" is a
 * polite request and still counts: those openers are deliberately absent.
 */
const QUESTION_OPENERS: ReadonlySet<string> = new Set([
  "how", "what", "why", "which", "where", "when", "who", "whom", "whose", "whether",
  "is", "are", "was", "were", "does", "do", "did", "should", "shall", "am",
  "cum", "ce", "de", "care", "unde", "cand", "cine", "oare", "trebuie", "este", "sunt", "exista",
])

/** The furthest a negation reaches, in words (commas count). */
const NEGATION_REACH = 6

/**
 * True when the prompt clearly asked for a change to the files, not for an
 * answer: some edit verb in it is neither negated nor inside a question.
 */
export function isCodevalancheEditShapedPrompt(prompt: unknown): boolean {
  const text = typeof prompt === "string" ? normalizeForIntent(prompt) : ""
  if (!text) return false
  for (const sentence of splitIntoSentences(text)) {
    const matches = [...sentence.matchAll(/[\p{L}\p{N}_]+(?:['-][\p{L}\p{N}_]+)*|,/gu)]
    const tokens = matches.map((match) => match[0])
    if (sentence.endsWith("?") && QUESTION_OPENERS.has(tokens[0] ?? "")) continue
    for (let index = 0; index < tokens.length; index += 1) {
      if (!EDIT_VERB_TOKEN.test(tokens[index]!)) continue
      if (isNegatedEditVerb(tokens, index)) continue
      if ((tokens[index] === "write" || tokens[index] === "scrie")
        && !hasWriteTarget(sentence.slice(matches[index]!.index! + tokens[index]!.length).split(",")[0] ?? "")) continue
      return true
    }
  }
  return false
}

function isNegatedEditVerb(tokens: readonly string[], verbIndex: number): boolean {
  // "make no changes", "change nothing".
  if (tokens.slice(verbIndex + 1, verbIndex + 3).some((token) => NEGATED_OBJECTS.has(token))) return true
  for (let index = verbIndex - 1; index >= 0 && verbIndex - index <= NEGATION_REACH; index -= 1) {
    const token = tokens[index]!
    if (isNegationCue(token)) return true
    if (NEGATION_SCOPE_BREAKERS.has(token)) return false
    // A comma or "and" after an OBJECT starts a new instruction ("do not
    // change the header, add a footer"); after another verb it continues a
    // list the negation covers ("do not create, edit or delete files").
    if (token === "," || token === "and" || token === "si") {
      const before = tokens[index - 1] ?? ""
      if (!EDIT_VERB_TOKEN.test(before) && !isNegationCue(before)) return false
    }
  }
  return false
}

function isNegationCue(token: string): boolean {
  return NEGATION_CUES.has(token) || token.endsWith("n't") || token.startsWith("n-")
}

/**
 * Q84: true when the answer says THIS run changed files — "I've updated
 * `index.html`", "I created `game.js`", "The changes have been applied", "Am
 * modificat fișierul…". Deliberately first-person: a past-tense line with no
 * one claiming it ("- Updated `package.json`", "`README.md` has been updated")
 * is just as often a summary of a commit or of an earlier turn, and on a
 * read-only request that would be the Q84 false alarm again. Not claims
 * either: a promise ("I will fix…"), a suggestion ("you could update…"), a
 * denial ("I did not change any files", "I made no changes"), a condition
 * ("if I changed…"), an earlier turn ("earlier I updated…"), or anything in
 * a code block.
 */
export function isCodevalancheChangeClaimingAnswer(answer: unknown): boolean {
  const text = typeof answer === "string"
    ? normalizeForIntent(answer.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, "\n"))
    : ""
  if (!text) return false
  for (const sentence of splitIntoSentences(text)) {
    if (PAST_REFERENCE.test(sentence)) continue
    if (SELF_CHANGE_SUMMARY.test(sentence) || hasFirstPersonClaim(sentence) || hasChangesAppliedClaim(sentence)) {
      return true
    }
  }
  return false
}

/** Verbs whose object must be a FILE for the sentence to claim an edit. */
const CLAIM_VERBS_CREATING = ["created", "added", "wrote", "written", "saved"]
/** Verbs that change something that exists; "the code" or "the logic" is enough. */
const CLAIM_VERBS_CHANGING = [
  "updated", "fixed", "modified", "edited", "changed", "removed", "deleted", "renamed", "replaced",
  "implemented", "refactored", "rewrote", "rewritten", "repaired", "patched", "applied",
]
const RO_CLAIM_VERBS = [
  "modificat", "creat", "actualizat", "reparat", "adaugat", "sters", "scris", "rescris", "inlocuit",
  "redenumit", "implementat", "schimbat", "editat", "corectat", "salvat", "aplicat",
]
const WORD_END = String.raw`(?![\p{L}\p{N}_])`
/** A file named or quoted, a path, or the word for a file or folder. */
const FILE_OBJECT = new RegExp(
  String.raw`\x60[^\x60]+\x60|[\p{L}\p{N}_-]\.[a-z][a-z0-9]{0,7}${WORD_END}|[\p{L}\p{N}_.-]+[\\/][\p{L}\p{N}_.-]+`
  + String.raw`|(?<![\p{L}\p{N}_])(?:files?|folders?|director(?:y|ies)|readme|fisier\p{L}*|dosar\p{L}*)${WORD_END}`,
  "u",
)
/** Bare "write/scrie" can ask for an answer; only a file or workspace destination makes it an edit. */
const WRITE_DESTINATION = String.raw`(?:${FILE_OBJECT.source}|(?<![\p{L}\p{N}_])(?:workspace|project|proiect\p{L}*|repository|repo)${WORD_END})`
const WRITE_DIRECT_TARGET = new RegExp(
  String.raw`^\s+(?:(?:a|an|the|un|o|unui|unor)\s+)?${WRITE_DESTINATION}`,
  "u",
)
const WRITE_LOCATION_TARGET = new RegExp(
  String.raw`(?:^|\s)(?:in|into|to|within|on|at|la|pe)\s+(?:(?:a|an|the|un|o|unui|unor)\s+)?${WRITE_DESTINATION}`,
  "u",
)

function hasWriteTarget(afterVerb: string): boolean {
  return WRITE_DIRECT_TARGET.test(afterVerb) || WRITE_LOCATION_TARGET.test(afterVerb)
}
/** For the changing verbs, also the thing inside a file that was changed. */
const CODE_OBJECT = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:code|codul|logic|logica|component|components|function|functions|functia|page|pages|pagina|styles?|stylesheet|tests?|testul|testele)${WORD_END}`,
  "u",
)
const FIRST_PERSON_CLAIM = new RegExp(
  String.raw`(?:^|[^\p{L}\p{N}_'-])(?:(?:i|we)(?:'ve|'d|\s+have|\s+had)?(?:\s+(?:just|now|also|then|already|successfully|finally|quickly|fully|carefully|directly))*\s+(${[...CLAIM_VERBS_CREATING, ...CLAIM_VERBS_CHANGING, "made"].join("|")})`
  + String.raw`|am\s+(?:(?:deja|acum|si|mai|tot)\s+)*(${RO_CLAIM_VERBS.join("|")}))${WORD_END}`,
  "gu",
)
const MADE_CHANGES = new RegExp(
  String.raw`^\s+(?:the\s+|these\s+|those\s+|all\s+(?:the\s+)?|some\s+|a\s+few\s+|several\s+|your\s+)?(?:(?:requested|following|necessary|suggested)\s+)?(?:changes?|edits?|fix(?:es)?|updates?|modifications?)${WORD_END}`,
  "u",
)
/** "The changes have been applied", "the fix was saved": the run's own work, named. */
const CHANGES_APPLIED = new RegExp(
  String.raw`(?:^|[^\p{L}\p{N}_])(?:the|these|those|all|my|our)\s+(?:(?:requested|following|necessary)\s+)?(?:changes|edits|fix|fixes|updates)\s+(?:(?:have|has)\s+(?:(?:now|also|already|successfully)\s+)?been|were|was)\s+(?:successfully\s+)?(?:made|applied|saved|written)${WORD_END}`
  + String.raw`|(?:^|[^\p{L}\p{N}_])(?:modificarile|schimbarile)\s+(?:au\s+fost|sunt)\s+(?:aplicate|salvate|facute)${WORD_END}`,
  "u",
)
/** "Here's what I changed:" */
const SELF_CHANGE_SUMMARY = new RegExp(
  String.raw`(?:^|[^\p{L}\p{N}_])what\s+(?:i|we)(?:'ve|\s+have)?\s+(?:changed|updated|modified|fixed)${WORD_END}`,
  "u",
)
/** A sentence about an earlier turn or a commit, not about this run. */
const PAST_REFERENCE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:earlier|previously|previous|last\s+(?:time|turn|commit)|(?:the|that|this)\s+commit|anterior|mai\s+devreme)${WORD_END}`,
  "u",
)

function hasFirstPersonClaim(sentence: string): boolean {
  FIRST_PERSON_CLAIM.lastIndex = 0
  for (let match = FIRST_PERSON_CLAIM.exec(sentence); match; match = FIRST_PERSON_CLAIM.exec(sentence)) {
    const before = sentence.slice(0, match.index + 1).trim().split(/\s+/u).slice(-2)
    // "if I changed…" is a condition; "nu am modificat" is a denial.
    if (before.some((word) => word === "if" || word === "unless" || word === "whether" || word === "daca")) continue
    if (match[2] && before.at(-1) === "nu") continue
    const rest = sentence.slice(match.index + match[0].length, match.index + match[0].length + 140)
    // "I changed nothing", "I created no files".
    if (/^\s+(?:no|nothing|none|zero|niciun\p{L}*|nimic)(?![\p{L}\p{N}_])/u.test(rest)) continue
    const verb = match[1] ?? match[2] ?? ""
    if (verb === "made") {
      if (MADE_CHANGES.test(rest)) return true
      continue
    }
    if (FILE_OBJECT.test(rest)) return true
    if (!CLAIM_VERBS_CREATING.includes(verb) && CODE_OBJECT.test(rest)) return true
  }
  return false
}

function hasChangesAppliedClaim(sentence: string): boolean {
  const match = CHANGES_APPLIED.exec(sentence)
  if (!match) return false
  // "none of the changes were applied".
  const before = sentence.slice(0, match.index + 1).trim().split(/\s+/u).slice(-3)
  return !before.some((word) => isNegationCue(word) || word === "none" || word === "nothing")
}

/** Lower case, no diacritics, one apostrophe: "Don’t modifica fișierul" → "don't modifica fisierul". */
function normalizeForIntent(text: string): string {
  return stripDiacritics(text).replace(/[‘’ʼ]/gu, "'").toLowerCase().trim()
}

/** Sentences end at . ! ? ; : followed by a space, or at a line break — never inside `package.json`. */
function splitIntoSentences(text: string): string[] {
  return text.split(/(?<=[.!?;:])\s+|\n+/u).map((sentence) => sentence.trim()).filter(Boolean)
}

type CodevalancheDesktopRunWriteOutcomeInput = {
  /** The user's visible prompt for this turn. */
  readonly prompt: unknown
  /** Terminal status of the run, as the kernel recorded it. */
  readonly runStatus: string | null | undefined
  /** Paths the transcript already lists as changed. */
  readonly changedPaths: readonly string[]
  /** The write-safety guard's report, when the provider wired one. */
  readonly writeSafety?: CodevalancheAgentExternalAgentWorkspaceWriteSafety | null
  /**
   * Q84: the run's own final answer. An answer that says it wrote files owes
   * the receipt on any prompt; absent, only the request decides.
   */
  readonly assistantMessage?: unknown
  /** Successful write events reported by the harness, independent of prose. */
  readonly recordedWritePaths?: readonly string[]
}

/**
 * The "No files changed" receipt line, or null when the turn does not owe one.
 *
 * Null whenever: the run did not finish normally (its own failure copy is the
 * receipt), neither the request asked for an edit nor the answer claims one
 * (Q84), the diff listed files, the write-safety guard saw created, rewritten,
 * emptied or deleted files, the run committed
 * its own work (an empty diff after a commit says nothing), or no guard
 * observed the workspace at all — in that last case this process does not KNOW
 * that nothing changed.
 *
 * An answer that claims an edit gets the sentence that says so, whatever the
 * request was: it is the more specific of the two things that are wrong.
 *
 * When the guard names regions git ignores, the claim is narrowed rather than
 * dropped: git can support "nothing changed among the files it watches", and
 * cannot support "nothing changed in the project", so the sentence says the
 * first and names the unchecked regions.
 */
export function describeCodevalancheDesktopNoFilesChangedReceipt(
  input: CodevalancheDesktopRunWriteOutcomeInput,
): string | null {
  if (input.runStatus !== "finished") return null
  if (input.changedPaths.length > 0) return null
  const writeSafety = input.writeSafety
  if (!writeSafety || !writeSafety.baselineCaptured) return null
  // The run committed its own work. `git diff HEAD` and `git status` are both
  // empty after a commit, so this turn's empty diff proves nothing about what
  // it wrote — a rewritten-and-committed file would read as "nothing changed".
  if (writeSafety.headMovedDuringRun) return null
  if (writeSafety.createdPaths.length > 0) return null
  // A file that was already untracked when the turn started and that the run
  // REWROTE is in no diff either: both desktop diff readers are
  // `git diff [HEAD]`, which ignores untracked paths. It is not created, not
  // empty and not gone, so before this line it blocked nothing and the bold
  // receipt printed over a rewritten page.
  if (readPaths(writeSafety.rewrittenPaths).length > 0) return null
  // A file the run REMOVED is in no diff and in no other list: it is simply
  // gone from `git status`, which is how a deleted page used to be reported
  // as a turn that wrote nothing.
  if (readPaths(writeSafety.deletedPaths).length > 0) return null
  // Tracked deletions usually reach the diff on their own, but not always: in
  // a commit-less workspace `git diff HEAD` exits 128 and reports nothing, and
  // a diff reader that fails reports nothing either. The guard saw the file go.
  if (readPaths(writeSafety.deletedTrackedPaths).length > 0) return null
  if (writeSafety.restoredEmptiedPaths.length > 0 || writeSafety.unrestoredEmptiedPaths.length > 0) return null
  const reported = readPaths(input.recordedWritePaths)
  if (reported.length === 0) return null
  // English bytes from the Studio bundle: the transcript is stored in English
  // and read in the reader's language at render.
  const ignored = readPaths(writeSafety.unobservedIgnoredPaths)
  if (ignored.length > 0) {
    return formatCodevalancheRunStatusCopy(
      "studio.runStatus.receiptWriteReportedNoChangeGitIgnored",
      { paths: listUpToThreePaths(reported), ignoredPaths: listUpToThreePaths(ignored) },
    )
  }
  return formatCodevalancheRunStatusCopy(
    "studio.runStatus.receiptWriteReportedNoChange",
    { paths: listUpToThreePaths(reported) },
  )
}

/** `a`, `b`, `c` and N more — the ignored regions, without a wall of paths. */
function listUpToThreePaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).map((filePath) => `\`${filePath}\``).join(", ")
  const remaining = paths.length - 3
  return remaining > 0
    ? formatCodevalancheRunStatusCopy("studio.runStatus.receiptPathsAndMore", { paths: shown, count: String(remaining) })
    : shown
}

/**
 * The section that USED to be appended to a finished run's answer for files
 * the run emptied or deleted, or null when it did neither. Restored files are
 * named with the bytes that came back; files whose pre-run content this
 * process never held are named as still empty, and files the run removed are
 * named as gone.
 *
 * Live defect 3 (owner, 9 Oct 2026: the display is deficient, it should behave
 * like Claude's own app): Codevalanche no longer writes this into the model's
 * reply. What the guard saw travels as structured data on the run
 * (`workspaceWriteSafety`, projected as `runFileSafety`) and is drawn inside
 * the run's changes card in the reader's language. This function stays as the
 * exact shape of the retired section: `stripCodevalancheDesktopLegacyFileSafetySection`
 * regenerates it to recognise the block in answers persisted before the
 * change, and the guard's suites read reports through it.
 */
function describeCodevalancheDesktopEmptiedFilesSection(
  writeSafety: CodevalancheAgentExternalAgentWorkspaceWriteSafety | null | undefined,
): string | null {
  if (!writeSafety || !writeSafety.baselineCaptured) return null
  const restored = writeSafety.restoredEmptiedPaths
  const unrestored = writeSafety.unrestoredEmptiedPaths
  const deleted = readPaths(writeSafety.deletedPaths)
  const deletedTracked = readPaths(writeSafety.deletedTrackedPaths)
  if (restored.length === 0 && unrestored.length === 0 && deleted.length === 0 && deletedTracked.length === 0) {
    return null
  }
  const emptied = restored.length > 0 || unrestored.length > 0
  const anyDeleted = deleted.length > 0 || deletedTracked.length > 0
  const lines = [
    !anyDeleted
      ? "## Files this run emptied"
      : emptied
        ? "## Files this run emptied or deleted"
        : "## Files this run deleted",
  ]
  for (const entry of restored) {
    lines.push(
      `- \`${entry.path}\` was left empty by this run and was put back from its pre-run content (${entry.restoredBytes.toLocaleString("en-US")} bytes).`,
    )
  }
  for (const entry of unrestored) {
    lines.push(
      `- \`${entry.path}\` was left empty by this run and is still empty: ${describeUnrestorableReason(entry.reason)}. Restore it from a checkpoint or from your editor's history.`,
    )
  }
  for (const filePath of deleted) {
    lines.push(
      `- \`${filePath}\` was deleted by this run and was not tracked by git, so nothing here can put it back. Restore it from a checkpoint or from your editor's history.`,
    )
  }
  for (const filePath of deletedTracked) {
    lines.push(
      `- \`${filePath}\` was deleted by this run and was tracked by git, so the version git last recorded can be put back with \`git restore -- ${filePath}\`.`,
    )
  }
  return lines.join("\n")
}

const LEGACY_FILE_SAFETY_SECTION_HEADERS: ReadonlySet<string> = new Set([
  "## Files this run emptied",
  "## Files this run emptied or deleted",
  "## Files this run deleted",
])
const LEGACY_RESTORED_LINE = /^- `(.+)` was left empty by this run and was put back from its pre-run content \((\d{1,3}(?:,\d{3})*) bytes\)\.$/u
const LEGACY_UNRESTORED_LINE = /^- `(.+)` was left empty by this run and is still empty: (it had unsaved changes before the run, so its previous content was never held here|it was never committed, so git holds no copy of what it used to contain)\. Restore it from a checkpoint or from your editor's history\.$/u
const LEGACY_DELETED_LINE = /^- `(.+)` was deleted by this run and was not tracked by git, so nothing here can put it back\. Restore it from a checkpoint or from your editor's history\.$/u
const LEGACY_DELETED_TRACKED_LINE = /^- `(.+)` was deleted by this run and was tracked by git, so the version git last recorded can be put back with `git restore -- (.+)`\.$/u

/**
 * A persisted answer with the retired files-emptied-or-deleted section taken
 * out, for DISPLAY only — the stored bytes are never rewritten.
 *
 * Identification is structural and exact, never by wording a model could also
 * write: a block (the transcript writer joined its sections with one blank
 * line) is removed only when it starts with one of the three headers the
 * writer used AND regenerating the section from the paths it names, through
 * `describeCodevalancheDesktopEmptiedFilesSection`, gives back the block byte
 * for byte. Anything else — half of it quoted, one changed word, another
 * order — is left exactly as written.
 *
 * The caller owes provenance: only a transcript row written by a run
 * (`runtimeWrittenTranscript`) may be passed through here.
 */
export function stripCodevalancheDesktopLegacyFileSafetySection(body: string): string {
  if (!body.includes("## Files this run ")) return body
  const blocks = body.split("\n\n")
  const kept = blocks.filter((block) => !isCodevalancheDesktopLegacyFileSafetySection(block))
  return kept.length === blocks.length ? body : kept.join("\n\n")
}

function isCodevalancheDesktopLegacyFileSafetySection(block: string): boolean {
  const [header, ...entries] = block.split("\n")
  if (!header || !LEGACY_FILE_SAFETY_SECTION_HEADERS.has(header) || entries.length === 0) return false
  const restoredEmptiedPaths: { path: string; restoredBytes: number }[] = []
  const unrestoredEmptiedPaths: CodevalancheAgentExternalAgentEmptiedFile[] = []
  const deletedPaths: string[] = []
  const deletedTrackedPaths: string[] = []
  for (const line of entries) {
    const restored = LEGACY_RESTORED_LINE.exec(line)
    if (restored) {
      restoredEmptiedPaths.push({ path: restored[1]!, restoredBytes: Number(restored[2]!.replace(/,/gu, "")) })
      continue
    }
    const unrestored = LEGACY_UNRESTORED_LINE.exec(line)
    if (unrestored) {
      unrestoredEmptiedPaths.push({
        path: unrestored[1]!,
        reason: unrestored[2]!.startsWith("it was never committed") ? "never_committed" : "unsaved_changes_before_run",
      })
      continue
    }
    const deleted = LEGACY_DELETED_LINE.exec(line)
    if (deleted) {
      deletedPaths.push(deleted[1]!)
      continue
    }
    const deletedTracked = LEGACY_DELETED_TRACKED_LINE.exec(line)
    if (deletedTracked) {
      deletedTrackedPaths.push(deletedTracked[1]!)
      continue
    }
    return false
  }
  return describeCodevalancheDesktopEmptiedFilesSection({
    format: "codevalanche.external_agent.workspace_write_safety.v1",
    baselineCaptured: true,
    headMovedDuringRun: false,
    createdPaths: [],
    rewrittenPaths: [],
    restoredEmptiedPaths,
    unrestoredEmptiedPaths,
    deletedPaths,
    deletedTrackedPaths,
    unobservedIgnoredPaths: [],
  }) === block
}

/**
 * The changed-file list the transcript should print: the diff's own paths plus
 * the files the run created, which no unified diff of tracked changes shows.
 * Order is stable — diff paths first, created paths after, no duplicates.
 */
export function mergeCodevalancheDesktopChangedAndCreatedPaths(
  changedPaths: readonly string[],
  writeSafety: CodevalancheAgentExternalAgentWorkspaceWriteSafety | null | undefined,
): string[] {
  const merged = new Set(changedPaths)
  if (!writeSafety || !writeSafety.baselineCaptured) return Array.from(merged)
  for (const created of writeSafety.createdPaths) {
    merged.add(created)
  }
  // Rewritten untracked files belong in the SAME list, not in a section of
  // their own: what happened to them is what happened to every other file the
  // diff names — the run changed them. They are last, and de-duplicated, so a
  // path a diff already named is not printed twice.
  for (const rewritten of readPaths(writeSafety.rewrittenPaths)) {
    merged.add(rewritten)
  }
  return Array.from(merged)
}

/**
 * One sentence to append to a FAILED run's message, or null.
 *
 * A failed run carries no output, so the transcript's emptied-files section
 * never runs for it — and a run that empties a file and then dies is exactly
 * the case this lane exists for. The failure sentence is the only text such a
 * run shows, so the restore is stated there.
 */
export function describeCodevalancheDesktopWriteSafetyFailureNote(
  writeSafety: CodevalancheAgentExternalAgentWorkspaceWriteSafety | null | undefined,
): string | null {
  if (!writeSafety || !writeSafety.baselineCaptured) return null
  const restored = writeSafety.restoredEmptiedPaths
  const unrestored = writeSafety.unrestoredEmptiedPaths
  const deleted = readPaths(writeSafety.deletedPaths)
  const parts: string[] = []
  if (restored.length > 0) {
    parts.push(
      `${listPaths(restored.map((entry) => entry.path))} ${restored.length === 1 ? "was" : "were"} left empty by this run and put back from ${restored.length === 1 ? "its" : "their"} pre-run content.`,
    )
  }
  for (const reason of ["unsaved_changes_before_run", "never_committed"] as const) {
    const group = unrestored.filter((entry) => entry.reason === reason)
    if (group.length === 0) continue
    const single = group.length === 1
    parts.push(
      `${listPaths(group.map((entry) => entry.path))} ${single ? "was" : "were"} left empty and could not be put back automatically, because ${describeUnrestorableReason(reason, single)}.`,
    )
  }
  if (deleted.length > 0) {
    const single = deleted.length === 1
    parts.push(
      `${listPaths(deleted)} ${single ? "was" : "were"} deleted by this run and ${single ? "was" : "were"} not tracked by git, so nothing here can put ${single ? "it" : "them"} back.`,
    )
  }
  const deletedTracked = readPaths(writeSafety.deletedTrackedPaths)
  if (deletedTracked.length > 0) {
    const single = deletedTracked.length === 1
    parts.push(
      `${listPaths(deletedTracked)} ${single ? "was" : "were"} deleted by this run and ${single ? "is" : "are"} tracked by git, so \`git restore\` puts back the version git last recorded.`,
    )
  }
  return parts.length > 0 ? parts.join(" ") : null
}

/**
 * Why the pre-run bytes are gone. The two cases are different advice, not
 * different wording: an unsaved edit may still be in the editor's undo stack,
 * while a file that was never committed has no copy anywhere in git — which is
 * every file a model writes into a fresh Codevalanche workspace, because the
 * workspace is `git init`-only until something commits.
 */
function describeUnrestorableReason(
  reason: CodevalancheAgentExternalAgentEmptiedFile["reason"],
  single = true,
): string {
  if (reason === "never_committed") {
    return single
      ? "it was never committed, so git holds no copy of what it used to contain"
      : "they were never committed, so git holds no copy of what they used to contain"
  }
  return single
    ? "it had unsaved changes before the run, so its previous content was never held here"
    : "they had unsaved changes before the run, so their previous content was never held here"
}

/**
 * A list of paths from a report, tolerating a report written by an older build
 * of the app: run state is persisted and re-rendered after an upgrade, so a
 * field added later is simply absent from the reports already on disk.
 */
function readPaths(value: readonly string[] | undefined): readonly string[] {
  return Array.isArray(value) ? value : []
}

function listPaths(paths: readonly string[]): string {
  const quoted = paths.map((filePath) => `\`${filePath}\``)
  if (quoted.length === 1) return quoted[0]!
  return `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`
}

function stripDiacritics(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "")
}
