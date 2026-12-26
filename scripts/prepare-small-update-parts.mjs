import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Small updates: lists the parts of a finished installer, for the signed feed.
// The app rebuilds the next installer from the one it already has plus HTTP
// ranges of the published file, so the list is all there is to publish.
// Offline proposal only. No feed writes, uploads, signing or installer execution.
//
// The cutting rule is the one in desktop/domains/updates/src/small_updates.rs;
// tests/fixtures/installer-files-cut.json holds the vector both must reproduce.
export const INSTALLER_FILES_SCHEMA = 'codevalanche.installer-files@2'
const CUT_BITS = 18
const MIN_PART = 2 ** (CUT_BITS - 2)
const MAX_PART = 2 ** (CUT_BITS + 2)
const MAX_PARTS = 8192
// The app refuses a feed above 256 KiB; the rest of the feed needs a few KiB.
const MAX_LIST_BYTES = 240 * 1024

const GEAR = Uint32Array.from({ length: 256 }, (_, index) =>
  createHash('sha256').update(`${INSTALLER_FILES_SCHEMA}\n${index}`).digest().readUInt32LE(0))

/** Length of the first part of `bytes`, which holds a full MAX_PART unless the file ends there. */
export function cutInstallerPart(bytes) {
  const end = Math.min(bytes.length, MAX_PART)
  if (end <= MIN_PART) return end
  let hash = 0
  for (let index = MIN_PART - 32; index < end; index++) {
    hash = ((hash << 1) + GEAR[bytes[index]]) >>> 0
    if (index >= MIN_PART && hash >>> (32 - CUT_BITS) === 0) return index + 1
  }
  return end
}

/** `{ sizeBytes, sha512, installerFiles }` for the installer at `file`. */
export async function describeInstallerFiles(file) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size === 0 || stat.size > 8 * 1024 ** 3) {
    throw new Error('installer_files_input_invalid')
  }
  const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const window = Buffer.allocUnsafe(8 * MAX_PART), whole = createHash('sha512'), parts = []
    let start = 0, filled = 0, offset = 0, ended = false
    for (;;) {
      if (!ended && filled - start < MAX_PART) {
        window.copy(window, 0, start, filled)
        filled -= start
        start = 0
        while (filled < window.length) {
          const { bytesRead } = await input.read(window, filled, window.length - filled, null)
          if (bytesRead === 0) { ended = true; break }
          filled += bytesRead
        }
      }
      if (start === filled) break
      const length = cutInstallerPart(window.subarray(start, filled))
      const bytes = window.subarray(start, start + length)
      whole.update(bytes)
      parts.push([length, createHash('sha256').update(bytes).digest('base64')])
      if (parts.length > MAX_PARTS) throw new Error('installer_files_list_too_large')
      start += length
      offset += length
    }
    if (offset !== stat.size) throw new Error('installer_files_input_truncated')
    const installerFiles = { schema: INSTALLER_FILES_SCHEMA, parts }
    if (parts.length > MAX_PARTS || JSON.stringify(installerFiles).length > MAX_LIST_BYTES) {
      throw new Error('installer_files_list_too_large')
    }
    return { sizeBytes: stat.size, sha512: whole.digest('base64'), installerFiles }
  } finally { await input.close() }
}

/** Offline only. Pass the returned copy to the existing signer, then check
 * the final serialized feed (including its signature) against the 256 KiB cap.
 */
export async function prepareSmallUpdateFeed(feed, file) {
  if (Object.hasOwn(feed, 'feedSignature')) throw new Error('installer_files_already_signed')
  const { sizeBytes, sha512, installerFiles } = await describeInstallerFiles(file)
  if (feed.installer?.sizeBytes !== sizeBytes || feed.installer.sha512 !== sha512) {
    throw new Error('installer_files_mismatch')
  }
  const proposal = { ...feed, installerFiles }
  if (Buffer.byteLength(JSON.stringify(proposal)) > 256 * 1024) throw new Error('installer_files_feed_too_large')
  return proposal
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, installer, output] = process.argv.slice(2)
  if (flag !== '--prototype' || !installer || !output || process.argv.length !== 5) {
    throw new Error('Usage: --prototype INSTALLER OUTPUT_JSON (unsigned local proposal)')
  }
  const text = `${JSON.stringify(await describeInstallerFiles(installer))}\n`
  const file = await open(output, 'wx')
  try {
    await file.writeFile(text)
    await file.close()
  } catch (error) {
    await file.close().catch(() => {})
    await rm(output, { force: true })
    throw error
  }
}
