/** Indexed views refer to the one raw assembly; generated text is only public markers. */
export type SecretStreamReader = {
  length: number
  /** Source grammar indexing, owned alongside the raw assembly, not a text buffer. */
  jsonFrames?: { object: boolean; state: number }[]
  read(start: number, end: number): string
  origin(start: number, end: number): [number, number]
}

type Part = { start: number; end: number; inputStart: number; inputEnd: number; literal: string | null }

export class SecretStreamView implements SecretStreamReader {
  length = 0
  private readonly parts: Part[] = []
  private hint = 0

  private readonly input: SecretStreamReader
  constructor(input: SecretStreamReader) { this.input = input }

  reference(start: number, end: number): number {
    const output = this.length
    if (start === end) return output
    const previous = this.parts.at(-1)
    if (previous && previous.literal === null && previous.inputEnd === start) {
      previous.end += end - start
      previous.inputEnd = end
    } else this.parts.push({ start: output, end: output + end - start, inputStart: start, inputEnd: end, literal: null })
    this.length += end - start
    return output
  }

  replace(start: number, end: number, literal: string): number {
    const output = this.length
    this.parts.push({ start: output, end: output + literal.length, inputStart: start, inputEnd: end, literal })
    this.length += literal.length
    return output
  }

  extendReplacement(end: number): void {
    const last = this.parts.at(-1)
    if (last && last.literal !== null) last.inputEnd = end
  }

  release(): void { this.parts.length = 0; this.length = 0; this.hint = 0 }

  private at(offset: number): number {
    if (this.parts[this.hint]?.start <= offset && offset < this.parts[this.hint]?.end) return this.hint
    if (offset >= (this.parts[this.hint]?.end ?? 0)) {
      while (this.hint + 1 < this.parts.length && offset >= this.parts[this.hint].end) this.hint += 1
      return this.hint
    }
    let low = 0, high = this.parts.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (this.parts[middle].end <= offset) low = middle + 1
      else high = middle
    }
    this.hint = low
    return low
  }

  read(start: number, end: number): string {
    if (start >= end) return ""
    const result: string[] = []
    for (let index = this.at(start); index < this.parts.length && start < end; index += 1) {
      const part = this.parts[index]
      const until = Math.min(end, part.end)
      result.push(part.literal === null
        ? this.input.read(part.inputStart + start - part.start, part.inputStart + until - part.start)
        : part.literal.slice(start - part.start, until - part.start))
      start = until
    }
    return result.join("")
  }

  origin(start: number, end: number): [number, number] {
    if (!this.parts.length) return [0, 0]
    const first = this.parts[this.at(start === this.length ? start - 1 : start)]
    // An empty range at a part boundary ends where the PREVIOUS part ends: reading
    // the next part instead maps the end past it (a literal "\n" was swallowed).
    const last = this.parts[this.at(end > start ? end - 1 : Math.max(0, end - 1))]
    return [
      this.input.origin(first.literal === null ? first.inputStart + start - first.start : first.inputStart, first.literal === null ? first.inputStart + start - first.start : first.inputStart)[0],
      this.input.origin(last.literal === null ? last.inputStart + end - last.start : last.inputEnd, last.literal === null ? last.inputStart + end - last.start : last.inputEnd)[1],
    ]
  }

  /** Final projection metadata, not a retained public prefix string. */
  edits(): { start: number; end: number; text: string }[] {
    const pieces: { start: number; end: number; text: string; literal: boolean }[] = []
    for (const part of this.parts) {
      if (part.literal !== null) {
        const [start, end] = this.input.origin(part.inputStart, part.inputEnd)
        pieces.push({ start, end, text: part.literal, literal: true })
      } else {
        // A range may refer to generated markers in the preceding view.
        const input = this.input
        if (input instanceof SecretStreamView) pieces.push(...input.flatten(part.inputStart, part.inputEnd))
      }
    }
    return mergeLiteralEdits(pieces)
  }

  private flatten(start: number, end: number): { start: number; end: number; text: string; literal: boolean }[] {
    const result: { start: number; end: number; text: string; literal: boolean }[] = []
    if (start >= end) return result
    for (let index = this.at(start); index < this.parts.length && start < end; index += 1) {
      const part = this.parts[index], until = Math.min(end, part.end)
      if (part.literal !== null) {
        const [rawStart, rawEnd] = this.input.origin(part.inputStart, part.inputEnd)
        result.push({ start: rawStart, end: rawEnd, text: part.literal.slice(start - part.start, until - part.start), literal: true })
      } else if (this.input instanceof SecretStreamView) {
        result.push(...this.input.flatten(part.inputStart + start - part.start, part.inputStart + until - part.start))
      }
      start = until
    }
    return result
  }
}

function mergeLiteralEdits(parts: { start: number; end: number; text: string; literal: boolean }[]) {
  const result: { start: number; end: number; text: string }[] = []
  for (const part of parts) {
    if (!part.literal) continue
    const previous = result.at(-1)
    if (previous && part.start < previous.end) {
      previous.end = Math.max(previous.end, part.end)
      previous.text += part.text
    } else result.push({ start: part.start, end: part.end, text: part.text })
  }
  return result
}
