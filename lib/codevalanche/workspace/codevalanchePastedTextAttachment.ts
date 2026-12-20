/**
 * #140 (owner, 12 Oct 2026): A LONG PASTE IS TEXT OF THE TURN.
 *
 * The composer collapses a paste of 5,000 characters or more into a chip, and
 * the chip travels as an attachment named `pasted-context-<time>.md|txt`
 * (`app/studio/_components/smartLargePaste.ts`). The chip is a display
 * convenience, exactly as Claude Code shows "[Pasted text #1 +N lines]" and
 * Codex "[Pasted Content N chars]" in their own input: in both CLIs the pasted
 * text then reaches the model as words of the turn, not as a file it has to
 * open. Until this module, Codevalanche handed the model a file path instead,
 * and a turn whose only content was the paste had no words at all, which
 * Claude Full refused before the CLI started (`claude_full_display_prompt_required`).
 *
 * One naming rule, shared by the composer that writes the name and the server
 * that recognises it. Pure: no Node, no DOM, so both sides import it.
 */

const CODEVALANCHE_PASTED_TEXT_ATTACHMENT_FILE_NAME_PREFIX = "pasted-context-"

const PASTED_TEXT_ATTACHMENT_FILE_NAME = /^pasted-context-\d{8}-\d{6}\.(?:md|txt)$/u
const PASTED_TEXT_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set(["text/markdown", "text/plain"])

/** The name a collapsed paste is stored under: `pasted-context-YYYYMMDD-HHMMSS.md|txt`, local time. */
export function formatCodevalanchePastedTextAttachmentFileName(now: Date, extension: "md" | "txt"): string {
  const pad = (part: number) => String(part).padStart(2, "0")
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("")
  return `${CODEVALANCHE_PASTED_TEXT_ATTACHMENT_FILE_NAME_PREFIX}${stamp}.${extension}`
}

/**
 * True for an attachment the composer made from a paste: its exact name and a
 * text type. A file the person attached under that same name is text too, so
 * reading it as words of the turn delivers the same content.
 */
export function isCodevalanchePastedTextAttachment(attachment: {
  readonly fileName: string
  readonly mimeType: string
  readonly kind?: string
}): boolean {
  if (attachment.kind !== undefined && attachment.kind !== "document") return false
  const mimeType = (attachment.mimeType.split(";", 1)[0] || "").trim().toLowerCase()
  return PASTED_TEXT_ATTACHMENT_MIME_TYPES.has(mimeType) && PASTED_TEXT_ATTACHMENT_FILE_NAME.test(attachment.fileName)
}

/**
 * The turn's text: the words the person typed, then each paste in the order it
 * was attached, separated by a blank line -- what the CLI would have received
 * had the paste stayed in the box. Nothing is added around them.
 */
export function composeCodevalanchePastedTextTurn(typed: string, pastedTexts: readonly string[]): string {
  return [typed, ...pastedTexts].filter((part) => part.trim().length > 0).join("\n\n")
}

/**
 * The stored body of a turn the person sent with files and no words.
 *
 * A conversation row needs a body, and every reader that shows no chips (the
 * phone, search, export) needs to know what the turn carried: its files' names,
 * one per line. The desktop transcript draws the chips themselves and shows no
 * body for such a row (`isCodevalancheAttachmentOnlyTurnBody`).
 */
function formatCodevalancheAttachmentOnlyTurnBody(
  attachments: readonly { readonly fileName: string }[],
): string {
  return attachments.map((attachment) => attachment.fileName.trim()).filter(Boolean).join("\n")
}

/** True when `body` is exactly the stored body of an attachment-only turn with these files. */
export function isCodevalancheAttachmentOnlyTurnBody(
  body: string,
  attachments: readonly { readonly fileName: string }[] | null | undefined,
): boolean {
  if (!attachments || attachments.length === 0) return false
  const expected = formatCodevalancheAttachmentOnlyTurnBody(attachments)
  return expected.length > 0 && body.trim() === expected
}
