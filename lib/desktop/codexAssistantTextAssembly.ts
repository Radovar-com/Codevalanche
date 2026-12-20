import type { SecretStreamReader } from "../agent/codevalancheSecretStreamSource.ts"

export type CodexRawTextPiece = { start: number; end: number; text: string; separator: string; context: CodexRawTextContext }

/** The raw source has one assembly owner, indexed by item; matcher states hold offsets. */
export class CodexRawTextContext implements SecretStreamReader {
  length = 0
  readonly pieces: CodexRawTextPiece[] = []
  readonly jsonFrames: { object: boolean; state: number }[] = []
  private hint = 0
  add(text: string, separator: string): CodexRawTextPiece {
    const piece = { start: this.length, end: this.length + text.length, text, separator, context: this }
    this.length = piece.end; this.pieces.push(piece)
    return piece
  }
  read(start: number, end: number): string {
    if (start >= end) return ""
    if (start < (this.pieces[this.hint]?.start ?? 0)) {
      let low = 0, high = this.pieces.length
      while (low < high) { const mid = (low + high) >>> 1; if (this.pieces[mid].end <= start) low = mid + 1; else high = mid }
      this.hint = low
    } else while (this.hint + 1 < this.pieces.length && this.pieces[this.hint].end <= start) this.hint += 1
    const parts: string[] = []
    for (let index = this.hint; index < this.pieces.length && start < end; index += 1) {
      const piece = this.pieces[index], until = Math.min(end, piece.end)
      parts.push(piece.text.slice(start - piece.start, until - piece.start)); start = until
    }
    return parts.join("")
  }
  origin(start: number, end: number): [number, number] { return [start, end] }
}

export class CodexAssistantTextAssembly {
  private readonly pieces: CodexRawTextPiece[] = []
  private readonly initial: string

  private readonly answer: { text: string; itemId: string | null }
  constructor(answer: { text: string; itemId: string | null }) {
    this.answer = answer
    this.initial = answer.text
    Object.defineProperty(answer, "text", { configurable: true, enumerable: true, get: () => this.raw() })
  }
  append(context: CodexRawTextContext, text: string, itemId: string | null): number {
    const start = context.length
    const changedItem = itemId !== null && this.answer.itemId !== null && itemId !== this.answer.itemId
    const separator = changedItem && (this.initial || this.pieces.length) ? "\n\n" : ""
    this.pieces.push(context.add(text, separator))
    if (itemId !== null) this.answer.itemId = itemId
    return start
  }
  raw(): string { return this.initial + this.pieces.map(piece => piece.separator + piece.text).join("") }
  safe(edits: Map<CodexRawTextContext, readonly { start: number; end: number; text?: string; readText?: () => string }[]>): string {
    const cursors = new Map<CodexRawTextContext, number>()
    const output: string[] = [this.initial]
    for (const piece of this.pieces) {
      output.push(piece.separator)
      const changes = edits.get(piece.context) ?? []
      let index = cursors.get(piece.context) ?? 0, through = piece.start
      while (index < changes.length && changes[index].end < piece.start) index += 1
      for (; index < changes.length && changes[index].start < piece.end; index += 1) {
        const edit = changes[index]
        if (edit.end <= through && edit.start !== edit.end) continue
        output.push(piece.text.slice(through - piece.start, Math.max(through, Math.min(piece.end, edit.start)) - piece.start))
        if (edit.start >= piece.start) output.push(edit.text ?? edit.readText?.() ?? "")
        through = Math.max(through, Math.min(piece.end, edit.end))
        if (edit.end >= piece.end) break
      }
      output.push(piece.text.slice(through - piece.start)); cursors.set(piece.context, index)
    }
    return output.join("")
  }
  dispose() {
    const raw = this.raw()
    Object.defineProperty(this.answer, "text", { configurable: true, enumerable: true, writable: true, value: raw })
    for (const piece of this.pieces) { piece.context.pieces.length = 0; piece.context.jsonFrames.length = 0 }
    this.pieces.length = 0
  }
}
