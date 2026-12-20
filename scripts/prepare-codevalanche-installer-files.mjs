import { constants } from 'node:fs'
import { lstat, mkdir, open, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'

// Offline proposal only. No feed writes, uploads, signing or installer execution.
const [flag, installer, output] = process.argv.slice(2)
if (flag !== '--prototype' || !installer || !output || process.argv.length !== 5) {
  throw new Error('Usage: --prototype INSTALLER OUTPUT_DIRECTORY (unsigned local proposal)')
}
const stat = await lstat(installer)
if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size === 0 || stat.size > 8 * 1024 ** 3) {
  throw new Error('installer_files_input_invalid')
}
// At most 1024 entries (~100 KiB compact), leaving room within the existing
// 256 KiB signed-feed limit. The full feed still needs its existing size gate.
const chunkSize = Math.max(1024 ** 2, Math.ceil(stat.size / (1024 * 1024 ** 2)) * 1024 ** 2)
const input = await open(installer, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
let owned = false
try {
  await mkdir(output)
  owned = true
  await mkdir(path.join(output, 'chunks'))
  const buffer = Buffer.alloc(chunkSize), files = [], sha512 = createHash('sha512')
  for (let offset = 0; offset < stat.size; offset += chunkSize) {
    const length = Math.min(chunkSize, stat.size - offset)
    const { bytesRead } = await input.read(buffer, 0, length, offset)
    if (bytesRead !== length) throw new Error('installer_files_input_truncated')
    const bytes = buffer.subarray(0, length)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const already = files.some(file => file.sha256 === sha256)
    if (!already) await writeFile(path.join(output, 'chunks', sha256), bytes, { flag: 'wx' })
    files.push({ sha256, sizeBytes: length })
    sha512.update(bytes)
  }
  await writeFile(path.join(output, 'installer-files-unsigned.json'), `${JSON.stringify({
    sizeBytes: stat.size, sha512: sha512.digest('base64'),
    installerFiles: { schema: 'codevalanche.installer-files@1', chunkSize, files },
  }, null, 2)}\n`, { flag: 'wx' })
} catch (error) {
  if (owned) await rm(output, { recursive: true, force: true })
  throw error
} finally { await input.close() }
