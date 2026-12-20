const WINDOWS_1252_CONTINUATION =
  "\\u0080-\\u00bf\\u0152\\u0153\\u0160\\u0161\\u0178\\u017d\\u017e\\u0192\\u02c6\\u02dc" +
  "\\u2013\\u2014\\u2018\\u2019\\u201a\\u201c\\u201d\\u201e\\u2020\\u2021\\u2022\\u2026" +
  "\\u2030\\u2039\\u203a\\u20ac\\u2122"

const LIKELY_UTF8_MOJIBAKE = new RegExp(
  `(?:[\\u00c2-\\u00cf][${WINDOWS_1252_CONTINUATION}]|\\u00e2[${WINDOWS_1252_CONTINUATION}]|\\ufffd)`,
  "u",
)

/** Finds text that was probably decoded as Latin-1/Windows-1252 instead of UTF-8. */
export function findLikelyUtf8MojibakeSnippet(content: string) {
  const match = LIKELY_UTF8_MOJIBAKE.exec(content)
  if (!match || match.index === undefined) return ""
  const start = Math.max(0, match.index - 80)
  const end = Math.min(content.length, match.index + 120)
  return content.slice(start, end).replace(/\r?\n/g, "\\n")
}

/**
 * Whether these bytes are text this product can carry without losing any of them.
 *
 * A utf8 decode NEVER fails in Node: an undecodable byte becomes U+FFFD, and
 * the replacement character re-encodes to three different bytes. So the only
 * honest test is the round trip. This is also exactly the boundary the Rust
 * kernel draws -- its `WriteFile` intent carries a Rust `String` -- so bytes
 * that fail here cannot be handed back to disk through the mutation door at all.
 */
export function isLosslessUtf8WorkspaceFileContent(bytes: Uint8Array): boolean {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  return Buffer.from(buffer.toString("utf8"), "utf8").equals(buffer)
}

/**
 * The one refusal for "these bytes are not text we can show or rewrite".
 *
 * THE DEFECT THIS REPLACES: a CP-1252 .txt/.csv/.php was decoded with U+FFFD in
 * place of every byte over 0x7F and offered to the user as the file. Saving it
 * back wrote the replacement characters over the original bytes, and "save a
 * copy" produced a corrupted duplicate that the activity ledger recorded as a
 * completed operation. Latin-1 passthrough was considered and rejected: it
 * round-trips the bytes but shows the user text the file does not contain, so
 * every edit is made against a fiction.
 */
export const CODEVALANCHE_WORKSPACE_NOT_UTF8_REASON =
  "This file is not valid UTF-8 text. Codevalanche will not show or rewrite it, because doing so "
  + "would replace the bytes it cannot decode. Convert it to UTF-8 with an editor that knows its "
  + "encoding, then reopen it here."

export class CodevalancheWorkspaceNonUtf8FileError extends Error {
  readonly code = "workspace_file_not_utf8"
  readonly relativePath: string

  constructor(relativePath: string) {
    super(`${CODEVALANCHE_WORKSPACE_NOT_UTF8_REASON} Path: ${relativePath}`)
    this.name = "CodevalancheWorkspaceNonUtf8FileError"
    this.relativePath = relativePath
  }
}

/** Decodes workspace file bytes as text, or refuses when that would lose bytes. */
export function decodeWorkspaceFileTextOrRefuse(bytes: Uint8Array, relativePath: string): string {
  if (!isLosslessUtf8WorkspaceFileContent(bytes)) {
    throw new CodevalancheWorkspaceNonUtf8FileError(relativePath)
  }
  return Buffer.isBuffer(bytes) ? bytes.toString("utf8") : Buffer.from(bytes).toString("utf8")
}
