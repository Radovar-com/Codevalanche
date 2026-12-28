import { cleanup } from "../../../../../lib/desktop/video/cleanup.ts"
import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { mixExportRequest, type MixExportResult } from "../../../../../lib/desktop/video/silentExport.ts"
import type { MixHistory, MixVariant } from "../../../../../lib/desktop/video/model.ts"
import { isMixExportBytes, isMixExportResult, isMixExportToken, isMixStepDone, mixExportChunk as chunkSize } from "../../../../../lib/generated/contracts/mix-replies.ts"
import { removeSpool } from "./exportSpool.ts"
import { browserExportOnly } from "./inputFormats.ts"

type NativeExportInvoke = <T = unknown>(command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers: Record<string, string> }) => Promise<T>
type NativeExportInput = {
  source: File
  history: Pick<MixHistory,"present"|"sourceDurationMs">
  variant: MixVariant
  hasAudio: boolean | undefined
  spoolId?: string
  signal: AbortSignal
  progress?: (percent: number) => void
}

// Use the worker's temporary namespace and lifetime. The window has async
// writable streams only. This file already contains a complete muxed MP4.
async function openOutput(id?: string) {
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return
  const name = "cv-mix-spool-v1-" + id + ".avc"
  let created = false
  try {
    const root = await navigator.storage.getDirectory()
    try {
      await root.getFileHandle(name)
      return
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "NotFoundError") return
    }
    const handle = await root.getFileHandle(name, { create: true })
    created = true
    const writer = await handle.createWritable()
    return { id, handle, writer }
  } catch {
    if (created) await removeSpool(id)
    return
  }
}

/** Inject the authorized Windows Studio invoke function. Pass the original
 * immutable File matching history. null means use the existing renderer.
 * Keep the returned spool alive until the URL is revoked. Release it before
 * retrying another renderer if post-export verification fails. */
export async function nativeExport(invoke: NativeExportInvoke, input: NativeExportInput): Promise<{ blob: Blob, stats: MixExportResult, spoolId?: string } | null> {
  const { source, history, variant, hasAudio, signal, progress } = input
  signal.throwIfAborted()
  if (browserExportOnly.has(source)) return null
  const plan = mixExportRequest("preflight_check_only", history, variant, hasAudio)
  if (!plan || source.type.split(";")[0] !== "video/mp4" || source.size < 32 || source.size > 320 * 1024 * 1024) return null
  let sourceId: string | undefined
  let disk: Awaited<ReturnType<typeof openOutput>>
  let committed = false
  let pending: Promise<unknown> | undefined
  const stop = () => {
    if (sourceId) pending ??= cleanup("export-close", () => invoke("mix_export_close", { sourceId }))
  }
  signal.addEventListener("abort", stop, { once: true })
  try {
    const token = await invoke("mix_export_open", { bytes: source.size })
    if (!isMixExportToken(token)) throw new MixError("mix_export_invalid")
    sourceId = token
    for (let offset = 0; offset < source.size; offset += chunkSize) {
      signal.throwIfAborted()
      const bytes = new Uint8Array(await source.slice(offset, offset + chunkSize).arrayBuffer())
      signal.throwIfAborted()
      const taken = await invoke("mix_export_append", bytes, { headers: { "x-mix-id": sourceId, "x-mix-offset": String(offset) } })
      if (!isMixStepDone(taken)) throw new MixError("mix_export_invalid")
      signal.throwIfAborted()
      progress?.(Math.floor(10 * (offset + bytes.length) / source.size))
    }
    signal.throwIfAborted()
    const stats = await invoke("mix_export_run", { request: { ...plan, sourceId } })
    signal.throwIfAborted()
    if (!isMixExportResult(stats) || stats.durationMs !== plan.durationMs || stats.frames !== Math.ceil(plan.durationMs * 30 / 1000) ||
        stats.bytes < 32 || stats.bytes > 512 * 1024 * 1024) return null
    disk = await openOutput(input.spoolId)
    const parts: Blob[] = []
    for (let offset = 0; offset < stats.bytes; offset += chunkSize) {
      signal.throwIfAborted()
      const bytes = await invoke("mix_export_read", { sourceId, offset })
      signal.throwIfAborted()
      if (!isMixExportBytes(bytes) || bytes.byteLength !== Math.min(chunkSize, stats.bytes - offset)) return null
      if (disk) await disk.writer.write(bytes)
      else parts.push(new Blob([bytes]))
      signal.throwIfAborted()
      progress?.(90 + Math.floor(9 * (offset + bytes.byteLength) / stats.bytes))
    }
    signal.throwIfAborted()
    let blob: Blob
    if (disk) {
      await disk.writer.close()
      const file = await disk.handle.getFile()
      if (file.size !== stats.bytes) return null
      blob = file.slice(0, file.size, "video/mp4")
    } else {
      blob = new Blob(parts, { type: "video/mp4" })
    }
    signal.throwIfAborted()
    progress?.(100)
    committed = true
    return { blob, stats, ...(disk ? { spoolId: disk.id } : {}) }
  } catch {
    signal.throwIfAborted()
    return null
  } finally {
    signal.removeEventListener("abort", stop)
    stop()
    await pending
    if (disk && (!committed || signal.aborted)) {
      await cleanup("export-writer", () => disk?.writer.abort())
      await removeSpool(disk.id)
    }
    signal.throwIfAborted()
  }
}
