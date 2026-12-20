import fs from "node:fs"

/**
 * Reading a JSONL journal without ever holding the whole journal.
 *
 * The old whole-file reader (`readNonEmptyLines`, removed in Lot G — G2) read the
 * file into one string and then built one array
 * holding every line of it. On the owner's journal that is 449 MB of file
 * decoded into a JS string and then split into 121491 more strings, before the
 * first byte is verified -- measured at 1.545 GB of peak heap and a 3.0 s open,
 * paid on the first agent request of every process. Nothing about the HMAC
 * chain needs that: the chain is walked line by line, in order, and each line
 * is finished with before the next one starts.
 *
 * So this is the same walk over the same bytes with a fixed-size window. The
 * visitor sees one line at a time and nothing retains it; peak memory is the
 * chunk plus the longest single line (2.28 MB in the owner's journal), not the
 * file.
 *
 * WHAT A SPAN MEANS. `byteOffset`/`byteLength` describe the line's bytes in the
 * file after ASCII whitespace has been trimmed from both ends -- the same
 * trimming the old whole-file reader applied, done on the bytes so the span can be
 * read back directly. The index built in
 * `codevalancheAgentDurableEventLogIndex.ts` seeks with exactly these spans, and
 * a span that did not round-trip would fail to parse as JSON there, which is a
 * refusal and not a silent difference.
 */

export type CodevalancheAgentDurableEventLogJsonlLine = {
  /** 1-based, counting only non-empty lines -- the numbering the audit chain uses. */
  lineNumber: number
  /** Byte offset of the line's first non-whitespace byte. */
  byteOffset: number
  /** Byte length of the trimmed line. */
  byteLength: number
  text: string
}

export type CodevalancheAgentDurableEventLogScanResult = {
  lineCount: number
  byteLength: number
  /** True when a visitor asked for the scan to end before the file did. */
  stopped: boolean
}

/**
 * 1 MiB. Large enough that a 449 MB file is 428 reads rather than a syscall per
 * line, small enough that the window is a rounding error next to the index it
 * feeds. A line longer than the chunk is not a special case: the carry buffer
 * grows to hold it and shrinks back afterwards.
 */
const DEFAULT_CHUNK_BYTES = 1_048_576

const ASCII_WHITESPACE = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20])

export function scanCodevalancheAgentDurableEventLogJsonl(input: {
  filePath: string
  chunkBytes?: number
  /**
   * Lot G — G2 (REL-01): read no byte at or past this offset. Crash recovery
   * walks only the committed prefix a transaction journal names; bytes an
   * interrupted append left after it are never part of the walk.
   */
  maxBytes?: number
  /** Begin at a known line boundary; maxBytes remains an absolute offset. */
  startBytes?: number
  /** Return "stop" to end the scan early. The line is not retained after it returns. */
  visit: (line: CodevalancheAgentDurableEventLogJsonlLine) => void | "stop"
}): CodevalancheAgentDurableEventLogScanResult {
  if (!fs.existsSync(/*turbopackIgnore: true*/ input.filePath)) {
    return { lineCount: 0, byteLength: 0, stopped: false }
  }
  const chunkBytes = Math.max(4096, input.chunkBytes ?? DEFAULT_CHUNK_BYTES)
  const byteLimit = input.maxBytes === undefined ? Number.POSITIVE_INFINITY : Math.max(0, input.maxBytes)
  const handle = fs.openSync(/*turbopackIgnore: true*/ input.filePath, "r")
  const chunk = Buffer.allocUnsafe(chunkBytes)
  // Bytes of a line that was cut by a chunk boundary. Holding them as BYTES is
  // what keeps a multi-byte character split across two reads intact: nothing is
  // decoded until a whole line is in hand.
  let carry: Buffer = Buffer.alloc(0)
  let carryOffset = 0
  let filePosition = Math.max(0, input.startBytes ?? 0)
  let lineCount = 0
  let stopped = false
  try {
    for (;;) {
      const wanted = Math.min(chunkBytes, byteLimit - filePosition)
      if (wanted <= 0) break
      const read = fs.readSync(handle, chunk, 0, wanted, filePosition)
      if (read === 0) break
      let searchFrom = 0
      let consumedFromChunk = 0
      for (;;) {
        const newlineIndex = chunk.indexOf(0x0a, searchFrom)
        if (newlineIndex === -1 || newlineIndex >= read) break
        const lineStart = filePosition + consumedFromChunk - carry.length
        const raw = carry.length > 0
          ? Buffer.concat([carry, chunk.subarray(consumedFromChunk, newlineIndex)])
          : chunk.subarray(consumedFromChunk, newlineIndex)
        const emitted = emit(raw, carry.length > 0 ? carryOffset : lineStart)
        carry = Buffer.alloc(0)
        consumedFromChunk = newlineIndex + 1
        searchFrom = consumedFromChunk
        if (emitted === "stop") { stopped = true; break }
      }
      if (stopped) break
      if (consumedFromChunk < read) {
        const tail = chunk.subarray(consumedFromChunk, read)
        if (carry.length === 0) carryOffset = filePosition + consumedFromChunk
        carry = carry.length === 0 ? Buffer.from(tail) : Buffer.concat([carry, tail])
      }
      filePosition += read
    }
    if (!stopped && carry.length > 0) emit(carry, carryOffset)
  } finally {
    fs.closeSync(handle)
    carry = Buffer.alloc(0)
  }
  return { lineCount, byteLength: filePosition, stopped }

  function emit(raw: Buffer, rawOffset: number): void | "stop" {
    let start = 0
    let end = raw.length
    while (start < end && ASCII_WHITESPACE.has(raw[start] as number)) start += 1
    while (end > start && ASCII_WHITESPACE.has(raw[end - 1] as number)) end -= 1
    if (end === start) return
    const text = raw.toString("utf8", start, end).trim()
    if (!text) return
    lineCount += 1
    return input.visit({
      lineNumber: lineCount,
      byteOffset: rawOffset + start,
      byteLength: end - start,
      text,
    })
  }
}

export type CodevalancheAgentDurableEventLogLineSpan = {
  byteOffset: number
  byteLength: number
}

/**
 * Reads back a set of spans the scan recorded, and nothing else.
 *
 * This is the read a projection takes once it knows WHICH lines it wants: one
 * run's events out of a journal holding four hundred runs' events. Spans that
 * sit next to each other -- which is the ordinary case, since a run's events
 * are appended together -- are coalesced into one read, so a run of 5000 events
 * is a handful of syscalls rather than 5000.
 *
 * `maxCoalesceGapBytes` is the slack accepted between two spans before they
 * stop being one read. It buys back the bytes of interleaved runs rather than
 * paying for a separate seek; it never changes WHICH spans are returned.
 */
export function readCodevalancheAgentDurableEventLogLineSpans(input: {
  filePath: string
  spans: readonly CodevalancheAgentDurableEventLogLineSpan[]
  maxCoalesceGapBytes?: number
}): string[] {
  if (input.spans.length === 0) return []
  const maxGap = input.maxCoalesceGapBytes ?? 65_536
  const order = input.spans.map((span, index) => ({ span, index }))
    .sort((left, right) => left.span.byteOffset - right.span.byteOffset)
  const result = new Array<string>(input.spans.length)
  const handle = fs.openSync(/*turbopackIgnore: true*/ input.filePath, "r")
  try {
    let cursor = 0
    while (cursor < order.length) {
      const first = order[cursor] as { span: CodevalancheAgentDurableEventLogLineSpan; index: number }
      let end = first.span.byteOffset + first.span.byteLength
      let next = cursor + 1
      while (next < order.length) {
        const candidate = order[next] as { span: CodevalancheAgentDurableEventLogLineSpan; index: number }
        if (candidate.span.byteOffset - end > maxGap
          || candidate.span.byteOffset + candidate.span.byteLength - first.span.byteOffset > DEFAULT_CHUNK_BYTES) break
        end = Math.max(end, candidate.span.byteOffset + candidate.span.byteLength)
        next += 1
      }
      const start = first.span.byteOffset
      const buffer = Buffer.allocUnsafe(end - start)
      let filled = 0
      while (filled < buffer.length) {
        const read = fs.readSync(handle, buffer, filled, Math.min(DEFAULT_CHUNK_BYTES, buffer.length - filled), start + filled)
        // A short read here means the file no longer holds the bytes the index
        // recorded -- it was truncated under us. Refusing is the only honest
        // answer; returning the uninitialised tail of the buffer would be
        // fabricating events.
        if (read === 0) throw new Error(`codevalanche_agent_event_log_line_span_truncated:${start + filled}`)
        filled += read
      }
      for (let entry = cursor; entry < next; entry += 1) {
        const { span, index } = order[entry] as { span: CodevalancheAgentDurableEventLogLineSpan; index: number }
        const from = span.byteOffset - start
        result[index] = buffer.toString("utf8", from, from + span.byteLength)
      }
      cursor = next
    }
  } finally {
    fs.closeSync(handle)
  }
  return result
}

