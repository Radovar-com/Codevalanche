import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import path from 'node:path'
import { openScratchFile } from '../../desktop/bridge/durable-file-io.mjs'
import { verifyCodevalancheDesktopUpdateFeedSignature } from './updates/codevalancheDesktopUpdateFeedSignature.ts'
import type { CodevalancheDesktopUpdateCandidate } from './updates/codevalancheDesktopUpdateService.ts'

type Chunk = { sha256: string; sizeBytes: number }
type Candidate = Pick<CodevalancheDesktopUpdateCandidate,
  'version' | 'channel' | 'commit' | 'fileName' | 'artifactUrl' | 'expectedTotalBytes' | 'sha512'>
export type CodevalancheInstallerFileRequest = {
  url: string; expectedSha256: string; expectedSizeBytes: number; stagingDir: string; destinationPath: string
}
export type CodevalancheInstallerFilesInput = {
  enabled?: boolean
  candidate: Candidate
  signedFeed: unknown
  baseInstallerPath: string
  versionDir: string
  partialPath: string
  signal?: AbortSignal
  downloadFile: (request: CodevalancheInstallerFileRequest) => Promise<void>
  publishInstaller: (assembledPath: string) => Promise<void>
  /** Test trust injection; production callers use the compiled feed keys. */
  trustedKeys?: readonly string[]
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
function manifest(input: CodevalancheInstallerFilesInput): { chunkSize: number; files: Chunk[] } {
  const verified = verifyCodevalancheDesktopUpdateFeedSignature(input.signedFeed, input.trustedKeys)
  if (!verified.ok) throw new Error('installer_files_unsigned')
  const body = verified.body, c = input.candidate, installer = body.installer, data = body.installerFiles
  if (!record(installer) || !record(data) || body.updatesHalted === true
    || body.version !== c.version || body.commit !== c.commit || body.channel !== c.channel
    || installer.url !== c.artifactUrl || installer.fileName !== c.fileName
    || installer.sha512 !== c.sha512 || installer.sizeBytes !== c.expectedTotalBytes
    || typeof c.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/u.test(c.sha512)
    || !Number.isSafeInteger(c.expectedTotalBytes) || Number(c.expectedTotalBytes) <= 0
    || Number(c.expectedTotalBytes) > 8 * 1024 ** 3
    || data.schema !== 'codevalanche.installer-files@1'
    || !Number.isSafeInteger(data.chunkSize) || Number(data.chunkSize) < 65536 || Number(data.chunkSize) > 8 * 1024 ** 2
    || !Array.isArray(data.files) || data.files.length === 0 || data.files.length > 8192
    || data.files.length !== Math.ceil(Number(c.expectedTotalBytes) / Number(data.chunkSize))) {
    throw new Error('installer_files_manifest_invalid')
  }
  const url = new URL(c.artifactUrl)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('installer_files_url_invalid')
  const chunkSize = Number(data.chunkSize)
  const files = data.files.map((file, index) => {
    const expected = Math.min(chunkSize, Number(c.expectedTotalBytes) - index * chunkSize)
    if (!record(file) || Object.keys(file).length !== 2 || typeof file.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/u.test(file.sha256) || file.sizeBytes !== expected) throw new Error('installer_files_chunk_invalid')
    return { sha256: file.sha256, sizeBytes: expected }
  })
  return { chunkSize, files }
}

async function regularFile(file: string) {
  const info = await lstat(/*turbopackIgnore: true*/ file)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('installer_files_link_refused')
  const handle = await open(/*turbopackIgnore: true*/ file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  const opened = await handle.stat()
  if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev) {
    await handle.close()
    throw new Error('installer_files_identity_changed')
  }
  return handle
}

/** Reconstruct only an installer, never the installed application or its recovery journal.
 * A false result asks the caller to use its existing full-installer transfer.
 */
export async function stageCodevalancheInstallerFiles(input: CodevalancheInstallerFilesInput): Promise<boolean> {
  if (input.enabled !== true) return false
  let scratch: string | undefined
  const checkAbort = () => input.signal?.throwIfAborted()
  try {
    const { chunkSize, files } = manifest(input)
    checkAbort()
    if (path.resolve(/*turbopackIgnore: true*/ input.partialPath) !== path.join(path.resolve(/*turbopackIgnore: true*/ input.versionDir), 'installer.part')) return false
    await mkdir(/*turbopackIgnore: true*/ input.versionDir, { recursive: true })
    const directory = await lstat(/*turbopackIgnore: true*/ input.versionDir)
    if (!directory.isDirectory() || directory.isSymbolicLink()) return false
    try { await lstat(/*turbopackIgnore: true*/ input.partialPath); return false }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const base = await regularFile(input.baseInstallerPath)
    try {
      const baseInfo = await base.stat()
      if (baseInfo.size > 8 * 1024 ** 3) return false
      const index = new Map<string, number>()
      const buffer = Buffer.alloc(chunkSize)
      for (let offset = 0; offset < baseInfo.size; offset += chunkSize) {
        checkAbort()
        const length = Math.min(chunkSize, baseInfo.size - offset)
        const { bytesRead } = await base.read(buffer, 0, length, offset)
        if (bytesRead !== length) throw new Error('installer_files_base_truncated')
        index.set(digest(buffer.subarray(0, length)), offset)
      }
      scratch = await mkdtemp(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ input.versionDir, '.installer-files-'))
      const assembledPath = path.join(/*turbopackIgnore: true*/ scratch, 'assembled')
      const output = await openScratchFile(/*turbopackIgnore: true*/ assembledPath, 'wx', 0o600)
      const finalHash = createHash('sha512')
      try {
        for (const file of files) {
          checkAbort()
          const offset = index.get(file.sha256)
          let bytes: Buffer
          if (offset !== undefined) {
            const { bytesRead } = await base.read(buffer, 0, file.sizeBytes, offset)
            bytes = buffer.subarray(0, bytesRead)
          } else {
            const destinationPath = path.join(/*turbopackIgnore: true*/ scratch, file.sha256)
            await input.downloadFile({ url: `${input.candidate.artifactUrl}.chunks/${file.sha256}`,
              expectedSha256: file.sha256, expectedSizeBytes: file.sizeBytes, stagingDir: scratch, destinationPath })
            checkAbort()
            const downloaded = await regularFile(destinationPath)
            try {
              if ((await downloaded.stat()).size !== file.sizeBytes) throw new Error('installer_files_size_mismatch')
              bytes = await downloaded.readFile()
            } finally { await downloaded.close() }
            await rm(/*turbopackIgnore: true*/ destinationPath)
          }
          if (bytes.length !== file.sizeBytes || digest(bytes) !== file.sha256) throw new Error('installer_files_hash_mismatch')
          await output.writeFile(bytes)
          finalHash.update(bytes)
        }
        if (finalHash.digest('base64') !== input.candidate.sha512) throw new Error('installer_files_final_hash_mismatch')
        await output.sync()
      } finally { await output.close() }
      checkAbort()
      // The existing native downloader owns publication and crash recovery.
      await input.publishInstaller(assembledPath)
      return true
    } finally { await base.close() }
  } catch { return false }
  finally { if (scratch) await rm(/*turbopackIgnore: true*/ scratch, { recursive: true, force: true }).catch(() => undefined) }
}
