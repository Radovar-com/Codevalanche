import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { getPackagedFilePublisher } from "../../lib/desktop/codevalancheKernelHostPath.ts"

function checkSignal(signal) {
  if (!signal?.aborted) return
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  error.code = "ABORT_ERR"
  throw error
}

export function isMissingFsError(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR"
}
export function isTransientFsLockError(error, platform = process.platform) {
  return platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(error?.code)
}

/** Only sharing/permission contention retries; the original error survives. */
export function renameWithTransientRetrySync(source, destination, options = {}) {
  const deadline = Date.now() + (options.budgetMs ?? 600)
  let backoff = 10
  for (;;) {
    try {
      const from = options.preparePath?.(source) ?? source
      const to = options.preparePath?.(destination) ?? destination
      ;(options.rename ?? fs.renameSync)(from, to)
      return
    } catch (error) {
      const remaining = deadline - Date.now()
      if (!isTransientFsLockError(error) || remaining <= 0) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(backoff, remaining))
      backoff = Math.min(160, backoff * 2)
    }
  }
}
export async function renameWithTransientRetry(source, destination, options = {}) {
  const deadline = Date.now() + (options.budgetMs ?? 1000)
  let backoff = 10
  for (;;) {
    checkSignal(options.signal)
    try {
      const from = options.preparePath?.(source) ?? source
      const to = options.preparePath?.(destination) ?? destination
      await (options.rename ?? fsp.rename)(from, to)
      return
    } catch (error) {
      const remaining = deadline - Date.now()
      if (!isTransientFsLockError(error) || remaining <= 0) throw error
      await delay(Math.min(backoff, remaining), undefined, { signal: options.signal })
      backoff = Math.min(160, backoff * 2)
    }
  }
}

// File bytes have already been flushed before publication. Directory flushing
// is best effort; a post-publication failure cannot undo the committed write.
function syncDirectorySync(filePath) {
  let descriptor
  try {
    descriptor = fs.openSync(path.dirname(filePath), "r")
    fs.fsyncSync(descriptor)
  } catch {} finally { if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch {} } }
}
export async function syncFileDirectory(filePath) {
  let handle
  try { handle = await fsp.open(path.dirname(filePath), "r"); await handle.sync() } catch {}
  finally { if (handle) { try { await handle.close() } catch {} } }
}

/**
 * Live #80. A rename keeps the TEMP's Windows DACL, not the target's, so a temp
 * born beside a profile-root file carries the root's entries
 * (`CodexSandboxUsers:RX`) into it. `<profile>/.tmp-private` is created
 * owner-only by the credential authority at boot (`profile_files.rs`, which
 * also removes this writer's stale temps there by the name below): a temp born
 * there stays owner-only through the rename. Used only when it is a real
 * directory, never a link; never created here. ENOENT/EXDEV fall back to the
 * temp beside the target, the behaviour before this option.
 */
export const PRIVATE_STAGING_DIRECTORY_NAME = ".tmp-private"
export function privateStagingDirectoryFor(filePath) {
  return path.join(path.dirname(filePath), PRIVATE_STAGING_DIRECTORY_NAME)
}
/** The temp path inside `stagingDirectory`, or null when it is not a real directory. */
export function stagedTempPath(filePath, stagingDirectory) {
  if (typeof stagingDirectory !== "string" || !stagingDirectory) return null
  try {
    const stats = fs.lstatSync(stagingDirectory)
    if (!stats.isDirectory() || stats.isSymbolicLink()) return null
  } catch { return null }
  return path.join(stagingDirectory, `${path.basename(filePath)}.tmp.${process.pid}.${randomUUID()}`)
}
export function isStagingFallbackError(error) {
  return error?.code === "ENOENT" || error?.code === "EXDEV"
}

/** Both I/O policies resume the same transaction, including its failure cleanup. */
function completePublication(program, step = program.next()) {
  while (!step.done) {
    let result
    try {
      result = step.value()
    } catch (error) {
      step = program.throw(error)
      continue
    }
    if (result instanceof Promise) {
      return result.then(
        value => completePublication(program, program.next(value)),
        error => completePublication(program, program.throw(error)),
      )
    }
    step = program.next(result)
  }
}

function checkPublicationResult(result) {
  if (!result || typeof result !== "object") {
    throw new Error("Native file publication did not return a result")
  }
  if (result.code) throw Object.assign(new Error(result.message ?? result.code), { code: result.code })
}

function packagedPublication(operations, filePath, bytes, options) {
  if (!path.isAbsolute(filePath) || path.resolve(filePath) !== filePath
    || (typeof bytes !== "string" && !(bytes instanceof Uint8Array))) return null
  const allowed = new Set(["mode", "budgetMs", "stagingDirectory"])
  if (Object.keys(options).some(key => !allowed.has(key))) return null
  if (options.mode !== undefined && options.mode !== 0o600) return null
  const budget = options.budgetMs ?? operations.budgetMs
  if (!Number.isInteger(budget) || budget < 0 || budget > 0xffff_ffff) return null
  const privateStage = options.stagingDirectory !== undefined
  if (privateStage && options.stagingDirectory !== privateStagingDirectoryFor(filePath)) return null

  const publisher = getPackagedFilePublisher()
  if (!publisher) return null
  const args = [filePath, Buffer.from(bytes), budget, privateStage, randomUUID()]
  if (!operations.async) return () => checkPublicationResult(publisher.publishDurableFile(...args))
  if (!publisher.publishDurableFileAsync) return null
  return () => publisher.publishDurableFileAsync(...args).then(checkPublicationResult)
}

function publishWith(operations, filePath, bytes, options = {}) {
  const native = packagedPublication(operations, filePath, bytes, options)
  if (native) return native()
  return completePublication(publishDurably(filePath, bytes, options, operations))
}

const syncFileOperations = {
  budgetMs: 600,
  mkdir: (filePath) => fs.mkdirSync(path.dirname(filePath), { recursive: true }),
  open: (temp, options) => fs.openSync(temp, "wx", options.mode),
  write: (descriptor, bytes) => fs.writeFileSync(descriptor, bytes),
  sync: (descriptor) => fs.fsyncSync(descriptor),
  close: (descriptor) => fs.closeSync(descriptor),
  publish: renameWithTransientRetrySync,
  syncDirectory: syncDirectorySync,
  discard: (temp) => fs.rmSync(temp, { force: true }),
}
const asyncFileOperations = {
  async: true,
  budgetMs: 1000,
  mkdir: (filePath) => fsp.mkdir(path.dirname(filePath), { recursive: true }),
  open: (temp, options) => fsp.open(temp, "wx", options.mode),
  write: (handle, bytes) => handle.writeFile(bytes),
  sync: (handle) => handle.sync(),
  close: (handle) => handle.close(),
  publish: renameWithTransientRetry,
  syncDirectory: syncFileDirectory,
  discard: (file) => fsp.unlink(file),
}

const publishSynchronously = publishWith.bind(null, syncFileOperations)
async function publishAsynchronously(filePath, bytes, options) {
  return publishWith(asyncFileOperations, filePath, bytes, options)
}
export {
  publishSynchronously as writeFileAtomicDurableSync,
  publishAsynchronously as writeFileAtomicDurable,
}

// The same publication steps drive synchronous lease callers and async Node
// writers. Each step is a thunk, so its own I/O error reaches the cleanup here.
function* publishDurably(filePath, bytes, options, io) {
  // A contained caller provides a path resolver and owns directory creation.
  if (!options.preparePath) yield () => io.mkdir(filePath)
  const staged = stagedTempPath(filePath, options.stagingDirectory)
  if (staged) {
    try { return yield* publishThroughTemp(staged, filePath, bytes, options, io) } catch (error) {
      if (!isStagingFallbackError(error)) throw error
    }
  }
  yield* publishThroughTemp(`${filePath}.tmp.${process.pid}.${randomUUID()}`, filePath, bytes, options, io)
}
function* publishThroughTemp(stagingPath, filePath, bytes, options, io) {
  const prepare = options.preparePath ?? ((file) => file)
  const temp = prepare(stagingPath)
  let handle
  let created = false
  try {
    handle = yield () => io.open(temp, options)
    created = true
    yield () => io.write(handle, bytes)
    yield () => io.sync(handle)
    yield () => io.close(handle)
    handle = undefined
    // The retry helper applies the containment resolver at each actual rename.
    yield () => io.publish(temp, filePath, options)
    yield () => io.syncDirectory(filePath)
  } catch (error) {
    if (handle !== undefined) { try { yield () => io.close(handle) } catch {} }
    if (created) { try { yield () => io.discard(prepare(temp)) } catch {} }
    throw error
  }
}

/** Mutation reads never convert uncertain data into an empty document. */
/** @returns {Promise<{kind: "absent"} | {kind: "text", text: string}>} */
export async function readFileForUpdate(filePath, readText = (file) => fsp.readFile(file, "utf8")) {
  try { return { kind: "text", text: await readText(filePath) } } catch (error) {
    if (isMissingFsError(error)) return { kind: "absent" }
    throw error
  }
}
/** @returns {{kind: "absent"} | {kind: "text", text: string}} */
export function readFileForUpdateSync(filePath) {
  try { return { kind: "text", text: fs.readFileSync(filePath, "utf8") } } catch (error) {
    if (isMissingFsError(error)) return { kind: "absent" }
    throw error
  }
}
/** Caller holds its mutation lock and has re-read the current document. */
export async function quarantineUnreadableFile(filePath, options = {}) {
  const destination = `${filePath}.corrupt-${Date.now()}-${randomUUID()}`
  await renameWithTransientRetry(filePath, destination, options)
  return destination
}
/** Synchronous mutation callers have already re-read the exact document. */
export function quarantineUnreadableFileSync(filePath, options = {}) {
  const destination = `${filePath}.corrupt-${Date.now()}-${randomUUID()}`
  renameWithTransientRetrySync(filePath, destination, options)
  return destination
}

/** Called under the ledger partition lock, before its next acknowledged append. */
export async function repairJsonlTornTail(filePath) {
  const handle = await fsp.open(filePath, "r+")
  try {
    const size = (await handle.stat()).size
    if (size === 0) return
    let cursor = size, start = 0, end = size, seenData = false, found = false
    const chunk = Buffer.alloc(4096)
    while (cursor > 0 && !found) {
      const length = Math.min(chunk.length, cursor)
      cursor -= length
      const { bytesRead } = await handle.read(chunk, 0, length, cursor)
      for (let index = bytesRead - 1; index >= 0; index -= 1) {
        const byte = chunk[index]
        if (!seenData && [10, 13, 32, 9].includes(byte)) continue
        if (!seenData) { seenData = true; end = cursor + index + 1 }
        if (byte === 10) { start = cursor + index + 1; found = true; break }
      }
    }
    if (!seenData) return
    const record = Buffer.alloc(end - start)
    let offset = 0
    while (offset < record.length) {
      const { bytesRead } = await handle.read(record, offset, record.length - offset, start + offset)
      if (bytesRead === 0) throw new Error("Usage ledger changed while repairing its tail.")
      offset += bytesRead
    }
    try {
      const text = record.toString("utf8")
      // The ledger reader ignores its pilot warning and other # comments.
      // They are complete lines, never a torn JSON record to truncate.
      if (!text.trimStart().startsWith("#")) JSON.parse(text)
    } catch {
      // A separator would leave a bad interior record. Remove the fragment.
      await handle.truncate(start)
      await handle.sync()
      return
    }
    const last = Buffer.alloc(1)
    await handle.read(last, 0, 1, size - 1)
    if (last[0] !== 10) { await handle.write(Buffer.from("\n"), 0, 1, size); await handle.sync() }
  } finally { await handle.close() }
}

// ---------------------------------------------------------------------------
// P12 (execution 36): the other write doors. Every write-capable file call in
// the product goes through this module (Node) or codevalanche-fs-journal's
// `atomic` (Rust); scripts/disciplina/scrieri-directe.mjs names any other one.
// A whole record goes through writeFileAtomicDurable[Sync] above; the doors
// below cover the remaining honest shapes, each named for what it promises.
// ---------------------------------------------------------------------------

/** Append-only log or ledger: the data reaches the disk before the call returns. A crash can
 * leave at most a torn last line, which readers of such files already skip or repair. */
export function appendFileDurableSync(filePath, data, options = {}) {
  if (options.mkdir) fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const descriptor = fs.openSync(filePath, "a", options.mode)
  try { fs.writeFileSync(descriptor, data); fs.fsyncSync(descriptor) } finally { fs.closeSync(descriptor) }
}
export async function appendFileDurable(filePath, data, options = {}) {
  if (options.mkdir) await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const handle = await fsp.open(filePath, "a", options.mode)
  try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
}

/** A new file that must not exist yet (a claim, a marker, a lock owner record): created
 * exclusively, written and synced. Throws EEXIST when another writer got there first. */
export function createExclusiveFileSync(filePath, data, options = {}) {
  const descriptor = fs.openSync(filePath, "wx", options.mode)
  try { fs.writeFileSync(descriptor, data); fs.fsyncSync(descriptor) } catch (error) {
    try { fs.closeSync(descriptor) } catch {}
    try { fs.rmSync(filePath, { force: true }) } catch {}
    throw error
  }
  fs.closeSync(descriptor)
}
export async function createExclusiveFile(filePath, data, options = {}) {
  const handle = await fsp.open(filePath, "wx", options.mode)
  try { await handle.writeFile(data); await handle.sync() } catch (error) {
    try { await handle.close() } catch {}
    try { await fsp.rm(filePath, { force: true }) } catch {}
    throw error
  }
  await handle.close()
}

/** A lock file or a file whose bytes nobody reads as a record: opened (created when missing,
 * never truncated) for the caller to lock or hold. Returns the descriptor / FileHandle. */
export function openLockFileSync(filePath, flags = "a+", mode) {
  return fs.openSync(filePath, flags, mode)
}
export async function openLockFile(filePath, flags = "a+", mode) {
  return fsp.open(filePath, flags, mode)
}

/** Moving a whole file or folder that already exists, in one rename (retried while Windows
 * briefly holds it). No bytes are written, so nothing can tear. */
export const moveEntrySync = renameWithTransientRetrySync
export const moveEntry = renameWithTransientRetry

/** A copy published whole: the destination is the old file or the full copy, never a part. */
export function copyFileAtomicDurableSync(source, destination, options = {}) {
  return publishSynchronously(destination, fs.readFileSync(source), options)
}
export async function copyFileAtomicDurable(source, destination, options = {}) {
  return publishAsynchronously(destination, await fsp.readFile(source), options)
}

/** Output nobody reads back as a durable record (a build artifact, a scratch or log file a
 * child process writes, a download staged before its verified publication). Plain write. */
export function writeScratchFileSync(filePath, data, options) {
  fs.writeFileSync(filePath, data, options)
}
export async function writeScratchFile(filePath, data, options) {
  await fsp.writeFile(filePath, data, options)
}
export function openScratchFileSync(filePath, flags = "w", mode) {
  return fs.openSync(filePath, flags, mode)
}
export async function openScratchFile(filePath, flags = "w", mode) {
  return fsp.open(filePath, flags, mode)
}
export function createScratchWriteStream(filePath, options) {
  return fs.createWriteStream(filePath, options)
}
/** Writes into a descriptor opened by one of the doors above. */
export function writeToDescriptorSync(descriptor, data, ...rest) {
  return fs.writeSync(descriptor, data, ...rest)
}
export function truncateDescriptorSync(descriptor, length = 0) {
  fs.ftruncateSync(descriptor, length)
}

/** An existing file opened for in-place writes (a ledger repaired under its own lock, a
 * preallocated download, a lease record rewritten in place): "r+" by default, never created.
 * The caller owns the durability argument (fsync what must survive). */
export function openExistingForWriteSync(filePath, flags = "r+") {
  return openScratchFileSync(filePath, flags)
}
export async function openExistingForWrite(filePath, flags = "r+") {
  return fsp.open(filePath, flags)
}

/** A descriptor / FileHandle that appends to a log ("a", or "a+" to read it back too), created
 * when missing. The caller writes and syncs; a crash leaves at most a torn last record. */
export function openAppendHandleSync(filePath, flags = "a", mode) {
  return openScratchFileSync(filePath, flags, mode)
}
export async function openAppendHandle(filePath, flags = "a", mode) {
  return fsp.open(filePath, flags, mode)
}

/** An exclusively created descriptor / FileHandle ("wx") the caller fills itself (a lock owner
 * record it fsyncs, a staging copy it publishes later). Throws EEXIST when it already exists. */
export function createExclusiveHandleSync(filePath, mode) {
  return openScratchFileSync(filePath, "wx", mode)
}
export async function createExclusiveHandle(filePath, mode) {
  return fsp.open(filePath, "wx", mode)
}

/** Append without fsync, for best-effort tallies a crash may lose (nobody's record of truth). */
export function appendScratchFileSync(filePath, data, options) {
  writeScratchFileSync(filePath, data, { ...(typeof options === "string" ? { encoding: options } : options), flag: "a" })
}

/** A durable whole copy streamed through the kernel (no read into memory): copied to a sibling,
 * synced, renamed over the destination. The destination is the old file or the full copy. */
export async function copyFileStreamingDurable(source, destination) {
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.copy.${process.pid}.${randomUUID()}`)
  try {
    await fsp.copyFile(source, temporary, fs.constants.COPYFILE_EXCL)
    const handle = await fsp.open(temporary, "r+")
    try { await handle.sync() } finally { await handle.close() }
    await renameWithTransientRetry(temporary, destination)
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  await syncFileDirectory(destination).catch(() => {})
}
