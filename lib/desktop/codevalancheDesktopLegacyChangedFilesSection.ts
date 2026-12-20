/**
 * Live register #11 (lot F-D, 9 Oct 2026): the "## Changed files" list, and the
 * "This project does not use Git..." sentence written under a list taken from
 * the turn's own record, which the desktop transcript appended to the model's
 * answer until this lot. They read as the model's own words (51 saved pages
 * carried them). New runs no longer write them
 * (`_runtimeTranscript.ts` `buildCodevalancheDesktopRunConversationMessage`);
 * answers saved before keep their bytes, and this module hides the generated
 * block at DISPLAY time only -- the same treatment live defect 3 gave the
 * retired "## Files this run ..." section
 * (`stripCodevalancheDesktopLegacyFileSafetySection`).
 *
 * A model can write "## Changed files" and a bulleted list itself, so the block
 * is never recognised by its words alone. It is removed only when ALL of this
 * holds, exactly as the writer produced it:
 *   - it is a whole section (the writer joined sections with one blank line);
 *   - its first line is exactly `## Changed files`;
 *   - 1 to 12 further lines, each exactly "- `path`", no path twice;
 *   - optionally, after exactly 12 of them, the line the writer added for the
 *     rest ("- … and N more", regenerated from the same bundle copy);
 *   - WHERE the writer put it: after it come only the sections the writer
 *     could put after it, in its order -- the no-Git sentence, the unconfirmed
 *     attachments sentence, and one final run-status line -- byte for byte.
 * Anything else -- a list the model wrote with its own words after it, a list
 * of the model's followed by ours (only ours, the last, goes), a changed word,
 * another order -- is left exactly as written. One case the bytes cannot tell
 * apart: a model's list byte-identical to ours as the very LAST section, with
 * nothing after it, is what the writer produced for an answer plus its files,
 * and is hidden too (display only; the stored bytes stay). A body that would
 * be left empty keeps its bytes, so a turn whose only saved words were the list
 * does not render as a blank answer.
 *
 * The caller owes provenance: only a transcript row written by a run
 * (`runtimeWrittenTranscript`) may be passed through here.
 */

import { formatCodevalancheRunStatusCopy } from "../localization/codevalancheRunStatusCopy.ts"

const CHANGED_FILES_HEADER = "## Changed files"
const CHANGED_FILES_MAX_LISTED = 12
const CHANGED_FILE_LINE = /^- `(.+)`$/u
const PATHS_AND_MORE_COUNT = /^[1-9]\d*$/u

/** The run-status lines the writer could end a body with after a file list. */
const LEGACY_FAILED_PREFIX = "The run failed: "
const LEGACY_FINAL_STATUS_LINES: ReadonlySet<string> = new Set([
  "The run failed.",
  formatCodevalancheRunStatusCopy("studio.runStatus.runStopped"),
  formatCodevalancheRunStatusCopy("studio.runStatus.interruptedContinued"),
  formatCodevalancheRunStatusCopy("studio.runStatus.interruptedRepeated"),
  formatCodevalancheRunStatusCopy("studio.runStatus.interruptedChecked"),
  formatCodevalancheRunStatusCopy("studio.runStatus.changesApplied"),
  formatCodevalancheRunStatusCopy("studio.runStatus.changesRejected"),
  // Literal bytes the transcript writer uses (`_runtimeTranscript.ts`).
  "The changes are ready for review. Check the diff, then choose Apply or Reject.",
  "The run was stopped without applying the changes.",
  "Stopped when Codevalanche closed.",
  "The run was interrupted before it finished. The words above are what it wrote so far, and it may have changed files.",
])

/**
 * A persisted answer with the retired Codevalanche "## Changed files" block
 * (and the no-Git sentence under it) taken out, for DISPLAY only. See the
 * module note for exactly what is recognised.
 */
export function stripCodevalancheDesktopLegacyChangedFilesSection(body: string): string {
  if (!body.includes(CHANGED_FILES_HEADER)) return body
  const blocks = body.split("\n\n")
  let end = blocks.length
  const last = blocks[end - 1]
  if (last !== undefined && (LEGACY_FINAL_STATUS_LINES.has(last) || last.startsWith(LEGACY_FAILED_PREFIX))) end -= 1
  if (end > 0 && blocks[end - 1] === formatCodevalancheRunStatusCopy("studio.runStatus.attachmentsNotConfirmed")) end -= 1
  const noGitSentence = end > 0 && blocks[end - 1] === formatCodevalancheRunStatusCopy("studio.runStatus.changedFilesWithoutGit")
  if (noGitSentence) end -= 1
  const listIndex = end - 1
  if (listIndex < 0 || !isCodevalancheDesktopLegacyChangedFilesBlock(blocks[listIndex]!)) return body
  const kept = [...blocks.slice(0, listIndex), ...blocks.slice(noGitSentence ? listIndex + 2 : listIndex + 1)]
  const stripped = kept.join("\n\n")
  return stripped.trim() ? stripped : body
}

function isCodevalancheDesktopLegacyChangedFilesBlock(block: string): boolean {
  const [header, ...lines] = block.split("\n")
  if (header !== CHANGED_FILES_HEADER || lines.length === 0) return false
  const paths: string[] = []
  for (const [index, line] of lines.entries()) {
    const listed = CHANGED_FILE_LINE.exec(line)
    if (listed && paths.length < CHANGED_FILES_MAX_LISTED) {
      paths.push(listed[1]!)
      continue
    }
    // The writer's "and N more" line: only after exactly twelve paths, last.
    if (index !== lines.length - 1 || paths.length !== CHANGED_FILES_MAX_LISTED) return false
    if (!isCodevalancheDesktopLegacyMoreLine(line)) return false
  }
  return paths.length > 0 && new Set(paths).size === paths.length
}

function isCodevalancheDesktopLegacyMoreLine(line: string): boolean {
  // Regenerated from the same bundle copy the writer used, so only its exact
  // bytes are recognised: "- " + receiptPathsAndMore({ paths: "…", count }).
  const prefix = `- ${formatCodevalancheRunStatusCopy("studio.runStatus.receiptPathsAndMore", { paths: "…", count: "\u0000" })}`
  const [before, after] = prefix.split("\u0000") as [string, string]
  if (!line.startsWith(before) || !line.endsWith(after)) return false
  const count = line.slice(before.length, line.length - after.length)
  return PATHS_AND_MORE_COUNT.test(count)
}
