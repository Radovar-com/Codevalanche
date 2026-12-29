import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { SampleStore } from "../mp4.ts"

type Spool = { frames: SampleStore, readonly pending?: Promise<void>, seal(): Promise<void>, dispose(): Promise<void> }

// Sync handles exist only in dedicated Workers, outside the UI's DOM declarations.
type SpoolAccess = {
  write(bytes: Uint8Array, options: { at: number }): number
  flush(): void
  close(): void
}
type WorkerFile = FileSystemFileHandle & { createSyncAccessHandle?(): Promise<SpoolAccess> }

function filename(id: string) {
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return
  return "cv-mix-spool-v1-" + id + ".avc"
}

function errorName(error: unknown) {
  return error && typeof error === "object" && "name" in error ? error.name : undefined
}

// The main thread can outlive a terminated encoder. Never enumerate or clear the OPFS root.
export async function removeSpool(id: string): Promise<void> {
  const name = filename(id)
  if (!name) return
  let root: FileSystemDirectoryHandle
  try { root = await navigator.storage.getDirectory() } catch { return }
  for (const delay of [0, 25, 50, 100, 200, 400, 800]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    try {
      await root.removeEntry(name)
      return
    } catch (error) {
      const reason = errorName(error)
      if (reason === "NotFoundError" || reason === "NotAllowedError" || reason === "SecurityError") return
      // The worker may still be releasing its exclusive handle.
    }
  }
}

// Layer compositing also supports DOM media, so it runs in the window. Its
// asynchronous writer must own the block until the write has completed.
function windowSpool(id: string, handle: FileSystemFileHandle, writer: FileSystemWritableFileStream,
  budget?: { left: number }): Spool {
  let pending: Promise<void> | undefined, sealed: Promise<void> | undefined, disposed: Promise<void> | undefined
  let size = 0
  const sink = {
    closed: false,
    file: undefined as File | undefined,
    write(bytes: Uint8Array) {
      const owned = bytes.slice()
      size += owned.length
      const next = pending ? pending.then(() => writer.write(owned)) : writer.write(owned)
      pending = next
      // Observe a rejection immediately. The next frame or seal still propagates it.
      void next.then(() => { if (pending === next) pending = undefined }, () => {})
    },
  }
  const frames = new SampleStore(budget, sink)
  async function finalize() {
    frames.flushBlocks()
    sink.closed = true
    await pending
    await writer.close()
    const file = await handle.getFile()
    if (disposed || file.size !== size) throw new MixError("spool_incomplete")
    sink.file = file
  }
  async function cleanup() {
    sink.closed = true
    sink.file = undefined
    // eslint-disable-next-line no-console -- the raw cause stays in the log; the page goes on without it
    await writer.abort().catch(error => console.debug("[mix] spool-already-closed", error))
    await removeSpool(id)
  }
  return {
    frames,
    get pending() { return pending },
    seal() {
      if (disposed) return Promise.reject(new MixError("spool_closed"))
      return sealed ??= finalize()
    },
    dispose() { return disposed ??= cleanup() },
  }
}

/** Before muxing, await seal(). Keep the file alive until the resulting URL is revoked.
 * A failed setup may use RAM. Once any packet is accepted, a write failure must abort the export.
 */
export async function exportSpool(id: string, budget?: { left: number }): Promise<Spool | undefined> {
  const name = filename(id)
  if (!name) return
  let handle: WorkerFile
  let access: SpoolAccess
  let created = false
  try {
    const root = await navigator.storage.getDirectory()
    // Never open a previous export for writing, even if a caller accidentally reuses an ID.
    try {
      await root.getFileHandle(name)
      return
    } catch (error) {
      if (errorName(error) !== "NotFoundError") return
    }
    handle = await root.getFileHandle(name, { create: true })
    created = true
    if (typeof document !== "undefined") return windowSpool(id, handle, await handle.createWritable(), budget)
    if (!handle.createSyncAccessHandle) {
      await removeSpool(id)
      return
    }
    access = await handle.createSyncAccessHandle()
  } catch (error) {
    if (created && errorName(error) !== "NoModificationAllowedError") await removeSpool(id)
    return
  }

  let offset = 0
  let disposal: Promise<void> | undefined
  let sealed: Promise<void> | undefined
  let failure: unknown
  const sink = {
    closed: false,
    file: undefined as File | undefined,
    write(bytes: Uint8Array) {
      if (sink.closed) throw new MixError("spool_closed")
      try {
        while (bytes.length) {
          const count = access.write(bytes, { at: offset })
          if (!Number.isInteger(count) || count <= 0 || count > bytes.length) throw new MixError("spool_write")
          offset += count
          bytes = bytes.subarray(count)
        }
      } catch (error) {
        failure = error
        close()
        throw error
      }
    },
  }
  const frames = new SampleStore(budget, sink)
  function close() {
    if (sink.closed) return
    sink.closed = true
    access.close()
  }
  async function finalize() {
    if (failure) throw failure
    try {
      frames.flushBlocks()
      access.flush()
    } finally {
      close()
    }
    const file = await handle.getFile()
    if (disposal || file.size !== offset) throw new MixError("spool_incomplete")
    sink.file = file
  }
  async function cleanup() {
    sink.file = undefined
    try { close() } finally { await removeSpool(id) }
  }
  return {
    frames,
    seal() {
      if (disposal) return Promise.reject(new MixError("spool_closed"))
      return sealed ??= finalize()
    },
    dispose() { return disposal ??= cleanup() },
  }
}
