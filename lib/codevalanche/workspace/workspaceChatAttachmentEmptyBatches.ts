import fs from "node:fs/promises"
import path from "node:path"

/**
 * EMPTY ATTACHMENT BATCH FOLDERS GO WITH THEIR LAST FILE (#79).
 *
 * The expiry pass removes picked-but-never-sent files, one by one. Their
 * `cab_*` batch folders stayed behind, empty, forever. This removes them on
 * the same pass, under the same attachment lock, and nothing else:
 *
 * - only direct children of `.creator/chat-attachments` named like a batch;
 * - only real folders: a junction or symlink is never removed or entered, and
 *   the attachments folder itself must not be one;
 * - only empty ones (`rmdir` refuses anything else), and only once they have
 *   been quiet for a minute, so a batch an upload has just created, in another
 *   copy of this module, is never taken from under it. A folder the pass has
 *   itself just emptied therefore goes on the next pass.
 */

const BATCH_DIRECTORY_PATTERN = /^cab_[A-Za-z0-9_-]{1,92}$/u
const CODEVALANCHE_CHAT_ATTACHMENT_EMPTY_BATCH_MIN_AGE_MS = 60_000

export async function removeEmptyCodevalancheChatAttachmentBatchDirectories(input: {
  readonly attachmentsRoot: string
  readonly nowMs?: number
  readonly minAgeMs?: number
}): Promise<number> {
  const root = path.resolve(input.attachmentsRoot)
  try {
    const stats = await fs.lstat(root)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return 0
    const parent = path.dirname(root)
    const expected = path.join(await fs.realpath(parent), path.basename(root))
    const real = await fs.realpath(root)
    const comparable = (value: string) => process.platform === "win32" ? value.toLowerCase() : value
    if (comparable(real) !== comparable(expected)) return 0
  } catch {
    return 0
  }
  const cutoffMs = (input.nowMs ?? Date.now()) - (input.minAgeMs ?? CODEVALANCHE_CHAT_ATTACHMENT_EMPTY_BATCH_MIN_AGE_MS)
  let removed = 0
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !BATCH_DIRECTORY_PATTERN.test(entry.name)) continue
    const batch = path.join(root, entry.name)
    try {
      const stats = await fs.lstat(batch)
      if (stats.isSymbolicLink() || !stats.isDirectory() || stats.mtimeMs > cutoffMs) continue
      if ((await fs.readdir(batch)).length > 0) continue
      await fs.rmdir(batch)
      removed += 1
    } catch {
      // Filled, removed or held meanwhile: it stays for the next pass.
    }
  }
  return removed
}
