import { measureCodevalancheDesktopPtyChunk as bytes } from "./codevalancheDesktopPtyOutputBuffer.ts"

export type CodevalanchePtyWriter = (data: string) => void | Promise<void>
/**
 * `Notice` is whatever the caller wants said when the frame reaches the sink. The queue never reads or
 * words it: the caller states the facts (what happened, how many bytes) and the surface chooses the
 * language, so no English sentence travels with the output.
 */
type Frame<Notice> = { data: string; fromOffset: number; toOffset: number; notice?: Notice; droppedBytes?: number; replayFromOffset?: number; checkpointOffset?: number | null; kind: "live" | "replay" }
/** One retained replay, one bounded live window, and at most one 32 KiB sink write. */
export function createCodevalancheDesktopPtyDelivery<Notice = unknown>(input: {
  onNotice: (notice: Notice, droppedBytes: number, kind: "live" | "replay") => void
  onFailure: (safeCursor: number) => void
  onResync: () => void
  onProgress?: () => void
}) {
  const queue: Array<Frame<Notice> & { bytes: number }> = []
  let writer: CodevalanchePtyWriter | null = null
  let safeCursor = 0, replayCursor = 0, liveBytes = 0, replayFrames = 0, epoch = 0
  let running: Promise<void> | null = null, busy = false, needsResync = false
  let resyncTimer: ReturnType<typeof setTimeout> | null = null
  const clear = () => { queue.length = 0; liveBytes = 0; replayFrames = 0 }
  const scheduleResync = () => {
    if (!needsResync || busy || !writer || resyncTimer !== null) return
    resyncTimer = setTimeout(() => { resyncTimer = null; needsResync = false; input.onResync() }, 0)
  }
  async function run(generation: number) {
    while (queue.length > 0 && writer && generation === epoch) {
      const frame = queue[0]!
      if (frame.notice) input.onNotice(frame.notice, frame.droppedBytes ?? 0, frame.kind)
      safeCursor = Math.max(safeCursor, frame.fromOffset)
      replayCursor = Math.max(replayCursor, frame.replayFromOffset ?? frame.fromOffset)
      let offset = frame.fromOffset
      for (let start = 0; start < frame.data.length;) {
        let end = start, size = 0
        while (end < frame.data.length) {
          const point = frame.data.codePointAt(end)!
          const width = point > 0xffff ? 4 : point > 0x7ff ? 3 : point > 0x7f ? 2 : 1
          if (size + width > 32 * 1024) break
          size += width; end += point > 0xffff ? 2 : 1
        }
        try { await writer(frame.data.slice(start, end)) }
        catch {
          if (generation === epoch) { clear(); needsResync = false; input.onFailure(safeCursor) }
          return
        }
        if (generation !== epoch) return
        offset += size; safeCursor = offset; start = end
        input.onProgress?.()
      }
      safeCursor = frame.toOffset
      const checkpoint = frame.kind === "live" ? frame.toOffset : frame.checkpointOffset
      if (typeof checkpoint === "number") replayCursor = checkpoint
      queue.shift()
      if (frame.kind === "live") liveBytes -= frame.bytes; else replayFrames -= 1
    }
  }
  const flush = (): Promise<void> => {
    if (busy) return running ?? Promise.resolve()
    if (!writer || queue.length === 0) { scheduleResync(); return Promise.resolve() }
    busy = true
    const generation = epoch
    running = run(generation).then(() => {
      busy = false; running = null
      if (generation === epoch) {
        // A host response may enqueue after run() drains but before this
        // completion callback. Its flush saw busy, so carry that work through
        // the same completion promise instead of waiting for another frame.
        if (writer && queue.length > 0) return flush()
        scheduleResync()
      }
    }, (error: unknown) => {
      busy = false; running = null
      throw error
    })
    return running
  }
  return {
    // The host accepts issued entry boundaries, not an arbitrary consumed slice.
    replayCursor: () => replayCursor,
    setWriter(next: CodevalanchePtyWriter) { writer = next },
    enqueue(frame: Frame<Notice>): boolean {
      const size = bytes(frame.data)
      if (queue.length >= 1024 || (frame.kind === "live" ? liveBytes + size > 256 * 1024 : replayFrames > 0 || size > 1024 * 1024)) {
        needsResync = true
        return false
      }
      if (frame.kind === "live") liveBytes += size; else replayFrames += 1
      queue.push({ ...frame, bytes: size })
      return true
    },
    requestResync() { needsResync = true; scheduleResync() },
    flush,
    dispose() {
      epoch += 1; writer = null; needsResync = false; clear()
      if (resyncTimer !== null) clearTimeout(resyncTimer)
      resyncTimer = null
    },
  }
}
