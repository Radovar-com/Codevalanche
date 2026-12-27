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
