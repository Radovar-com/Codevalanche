import { BARE_REFERENCE, isSecretAssignmentCodeInContext, isSecretAssignmentLiteral, readOwnerSecretAssignment, readOwnerSecretJsonChanges, redactSecretLikeJsonLines, redactSecretLikePlainText } from "./codevalancheSecretLikeRedaction.ts"
import { SecretStreamView, type SecretStreamReader } from "./codevalancheSecretStreamSource.ts"
import { CodevalancheSecretJsonPrefix } from "./codevalancheSecretJsonPrefix.ts"
import { secretShapeBodyAccepts, STREAM_SECRET_SHAPES } from "../codevalanche/redaction/secretShapes.ts"

const MARKER = "[REDACTED]"
type Sink = (index: number, code: number) => void
const word = (code: number) => code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95
const alpha = (code: number) => code >= 65 && code <= 90 || code >= 97 && code <= 122
const space = (code: number) => /\s/u.test(String.fromCharCode(code))
const valueDelimiter = (code: number) => space(code) || code === 59 || code === 39 || code === 34 || code === 96

/** Literal replacements precede the owner matcher, as in the whole-text API. */
class LiteralStage {
  readonly view: SecretStreamView
  private matched = 0
  private start = 0
  private readonly failure: number[] = []

  private readonly input: SecretStreamReader
  private readonly key: string
  private readonly sink: Sink
  constructor(input: SecretStreamReader, key: string, sink: Sink) {
    this.input = input; this.key = key; this.sink = sink
    this.view = new SecretStreamView(input)
    for (let index = 1, length = 0; index < key.length; index += 1) {
      while (length && key[index] !== key[length]) length = this.failure[length - 1] ?? 0
      if (key[index] === key[length]) length += 1
      this.failure[index] = length
    }
  }
  private release(count: number) {
    const output = this.view.reference(this.start, this.start + count)
    for (let index = 0; index < count; index += 1) this.sink(output + index, this.key.charCodeAt(index))
    this.start += count
    this.matched -= count
  }
  push(index: number, code: number) {
    while (this.matched && code !== this.key.charCodeAt(this.matched)) {
      this.release(this.matched - (this.failure[this.matched - 1] ?? 0))
    }
    if (code === this.key.charCodeAt(this.matched)) {
      if (!this.matched) this.start = index
      this.matched += 1
      if (this.matched === this.key.length) {
        const output = this.view.replace(this.start, index + 1, MARKER)
        this.matched = 0
        for (let offset = 0; offset < MARKER.length; offset += 1) this.sink(output + offset, MARKER.charCodeAt(offset))
      }
    } else {
      const output = this.view.reference(index, index + 1)
      this.sink(output, code)
    }
  }
  finish() { if (this.matched) this.release(this.matched) }
  hasTrailingPrefix(text: string): boolean {
    let matched = 0
    for (let index = 0; index < text.length; index += 1) {
      while (matched && text.charCodeAt(index) !== this.key.charCodeAt(matched)) matched = this.failure[matched - 1] ?? 0
      if (text.charCodeAt(index) === this.key.charCodeAt(matched)) matched += 1
      if (matched === this.key.length) matched = this.failure[matched - 1] ?? 0
    }
    return matched > 0
  }
}

/** A bare credential shape the stream recognizes, with its body test resolved once. */
type StreamShape = { readonly prefix: string; readonly min: number; readonly max: number | null; readonly accepts: (code: number) => boolean }
const STREAM_SHAPES: readonly StreamShape[] = STREAM_SECRET_SHAPES.map((shape) =>
  ({ prefix: shape.prefix, min: shape.min, max: shape.max, accepts: secretShapeBodyAccepts(shape.body) }))

class BareStage {
  readonly view: SecretStreamView
  private previousWord = false
  private prefix = ""
  /** The shape whose whole prefix is held, counting body characters. */
  private shape: number | null = null
  private start = 0
  private count = 0
  /** The shape being masked past its minimum, and how many body characters it has. */
  private masking: { shape: number; masked: number } | null = null

  private readonly input: SecretStreamReader
  private readonly sink: Sink
  constructor(input: SecretStreamReader, sink: Sink) { this.input = input; this.sink = sink; this.view = new SecretStreamView(input) }
  private pass(start: number, end: number) {
    const text = this.input.read(start, end), output = this.view.reference(start, end)
    for (let index = 0; index < text.length; index += 1) this.sink(output + index, text.charCodeAt(index))
    if (text) this.previousWord = word(text.charCodeAt(text.length - 1))
  }
  private reset() { this.prefix = ""; this.shape = null; this.count = 0 }
  private exact(prefix: string): number | null {
    const ordinal = STREAM_SHAPES.findIndex((shape) => shape.prefix === prefix)
    return ordinal < 0 ? null : ordinal
  }
  push(index: number, code: number) {
    if (this.masking) {
      const shape = STREAM_SHAPES[this.masking.shape]!
      if (shape.accepts(code) && (shape.max === null || this.masking.masked < shape.max)) {
        this.masking.masked += 1
        this.view.extendReplacement(index + 1); return
      }
      this.masking = null; this.previousWord = true
    }
    if (this.prefix) {
      if (this.shape !== null) {
        const shape = STREAM_SHAPES[this.shape]!
        if (shape.accepts(code)) {
          this.count += 1
          if (this.count === shape.min) {
            const output = this.view.replace(this.start, index + 1, MARKER)
            for (let offset = 0; offset < MARKER.length; offset += 1) this.sink(output + offset, MARKER.charCodeAt(offset))
            this.masking = { shape: this.shape, masked: this.count }
            this.reset()
          }
          return
        }
        this.pass(this.start, index); this.reset()
      } else {
        const prefix = this.prefix + String.fromCharCode(code)
        if (STREAM_SHAPES.some((shape) => shape.prefix.startsWith(prefix))) { this.prefix = prefix; this.shape = this.exact(prefix); return }
        this.pass(this.start, index); this.reset()
      }
    }
    if (!this.previousWord && STREAM_SHAPES.some((shape) => shape.prefix.charCodeAt(0) === code)) {
      this.start = index; this.prefix = String.fromCharCode(code); this.shape = this.exact(this.prefix); this.count = 0; return
    }
    const output = this.view.reference(index, index + 1)
    this.sink(output, code); this.previousWord = word(code)
  }
  finish() {
    if (this.prefix) this.pass(this.start, this.input.length)
    this.reset(); this.masking = null; this.previousWord = false
  }
}

type QuoteState = { prefix: number; value: number; quote: string; escape: boolean; close: number | null; checkedWord: boolean; partial: number | null }
class AssignmentStage {
  readonly view: SecretStreamView
  private mode: "idle" | "name-space" | "value" | "slash" | "unquoted" | "pending" | "trailing" | "quoted" = "idle"
  private pending = 0
  private valueStart = 0
  private valueEnd = 0
  private suffixIndices: number[] = []
  private wordLength = 0
  private firstAlpha = false
  private prefix = 0
  private slash = 0
  private quote: QuoteState | null = null

  private readonly input: SecretStreamReader
  private readonly sink: Sink
  constructor(input: SecretStreamReader, sink: Sink) { this.input = input; this.sink = sink; this.view = new SecretStreamView(input) }
  private pass(start: number, end: number) {
    const text = this.input.read(start, end), output = this.view.reference(start, end)
    for (let offset = 0; offset < text.length; offset += 1) this.sink(output + offset, text.charCodeAt(offset))
  }
  private mask(start: number, end: number) {
    const output = this.view.replace(start, end, MARKER)
    for (let offset = 0; offset < MARKER.length; offset += 1) this.sink(output + offset, MARKER.charCodeAt(offset))
  }
  private resetWord() { this.suffixIndices = []; this.wordLength = 0; this.firstAlpha = false }
  private nameStart(): number | null {
    if (!this.suffixIndices.length) return null
    const suffix = this.input.read(this.suffixIndices[0], this.suffixIndices.at(-1)! + 1)
    for (const key of ["API_KEY", "PASSWORD", "SECRET", "TOKEN"]) {
      if (!suffix.toUpperCase().endsWith(key)) continue
      const index = suffix.length - key.length
      if (this.wordLength === key.length || this.firstAlpha && this.wordLength > key.length && suffix[index - 1] === "_") return this.suffixIndices[index]
    }
    return null
  }
  /** A bare value ends: hidden only when the whole-text owner rule calls it a literal. True while still held. */
  private resolvePending(end: number, spaceFollows: boolean): boolean {
    const value = this.input.read(this.pending, end)
    if (!isSecretAssignmentLiteral(value) || isSecretAssignmentCodeInContext({ name: this.assignedName(), value, following: "" })) {
      this.pass(this.pending, end)
    } else if (spaceFollows && BARE_REFERENCE.test(value)) {
      // A bare name may start an expression (`cond ? a : b`): hold it and the
      // spaces after it until the next character on the line decides.
      this.valueEnd = end; this.mode = "trailing"; return true
    } else this.mask(this.pending, end)
    this.mode = "idle"; this.resetWord()
    return false
  }
  private resolveTrailing(end: number, code: number | null) {
    const following = code === null ? "" : String.fromCharCode(code)
    if (isSecretAssignmentCodeInContext({ name: "", value: this.input.read(this.pending, this.valueEnd), following })) this.pass(this.pending, end)
    else { this.mask(this.pending, this.valueEnd); this.pass(this.valueEnd, end) }
    this.mode = "idle"; this.resetWord()
  }
  /** The whole identifier being assigned, as the whole-text rule captures it. */
  private assignedName() {
    const head = this.input.read(Math.max(0, this.prefix - 64), this.prefix)
    const tail = this.input.read(this.prefix, this.valueStart - 1)
    return (/[A-Za-z0-9_]*$/u.exec(head)?.[0] ?? "") + tail.replace(/\s+$/u, "")
  }
  push(index: number, code: number) {
    if (this.mode === "quoted") { this.quoted(index, code); return }
    if (this.mode === "pending") {
      if (!valueDelimiter(code)) return
      if (this.resolvePending(index, space(code))) return
    }
    if (this.mode === "trailing") {
      if (space(code)) return
      this.resolveTrailing(index, code)
    }
    if (this.mode === "unquoted") {
      if (!valueDelimiter(code)) { this.view.extendReplacement(index + 1); return }
      this.mode = "idle"; this.resetWord()
    }
    if (this.mode === "slash") {
      if (code === 34 || code === 39) { this.pass(this.slash, index + 1); this.beginQuote(index + 1, "\\" + String.fromCharCode(code)); return }
      this.mask(this.slash, index); this.mode = "unquoted"
      this.push(index, code); return
    }
    // `==`, `=>`, `=~` right after the `=` are an operator, not an assignment.
    if (this.mode === "value" && index === this.valueStart && (code === 61 || code === 62 || code === 126)) {
      this.mode = "idle"; this.resetWord()
    }
    if (this.mode === "value") {
      if (space(code)) { this.pass(index, index + 1); return }
      if (code === 92) { this.slash = index; this.mode = "slash"; return }
      if (code === 34 || code === 39) { this.pass(index, index + 1); this.beginQuote(index + 1, String.fromCharCode(code)); return }
      // Held whole until it ends, then decided by the same rule as the whole text.
      if (!valueDelimiter(code)) { this.pending = index; this.mode = "pending"; return }
      this.mode = "idle"; this.resetWord()
    }
    if (this.mode === "name-space") {
      if (space(code)) { this.pass(index, index + 1); return }
      if (code === 61) { this.pass(index, index + 1); this.mode = "value"; this.valueStart = index + 1; return }
      this.mode = "idle"; this.resetWord()
    }
    if (!word(code)) {
      const start = this.nameStart()
      if (start !== null && (code === 61 || space(code))) {
        this.prefix = start; this.mode = code === 61 ? "value" : "name-space"; this.valueStart = index + 1
      }
      this.pass(index, index + 1); this.resetWord(); return
    }
    if (!this.wordLength) this.firstAlpha = alpha(code)
    this.wordLength += 1
    this.suffixIndices.push(index); if (this.suffixIndices.length > 9) this.suffixIndices.shift()
    this.pass(index, index + 1)
  }
  private beginQuote(value: number, quote: string) {
    this.quote = { prefix: this.prefix, value, quote, escape: false, close: null, checkedWord: false, partial: null }
    this.mode = "quoted"
  }
  private replay(start: number, end: number) {
    this.mode = "idle"; this.quote = null; this.resetWord()
    for (let index = start; index < end; index += 1) this.push(index, this.input.read(index, index + 1).charCodeAt(0))
  }
  private resolveQuote(end: number, lookahead: boolean) {
    const q = this.quote!, text = this.input.read(q.prefix, end), match = readOwnerSecretAssignment(text)
    const close = q.close
    if (close !== null && match?.end === close - q.prefix && match.endQuote === q.quote) {
      const valueEnd = close - q.quote.length
      if (q.partial === null) this.mask(q.value, valueEnd)
      else this.view.extendReplacement(valueEnd)
      this.pass(valueEnd, close)
      this.mode = "idle"; this.quote = null; this.resetWord()
      if (lookahead) this.push(end - 1, text.charCodeAt(text.length - 1))
      return
    }
    let replay = q.value
    if (match?.quote === q.quote) {
      replay = q.prefix + match.end
      if (q.partial === null) this.mask(q.value, replay)
    }
    this.replay(replay, end)
  }
  private quoted(index: number, code: number) {
    const q = this.quote!
    if (q.close !== null) { this.resolveQuote(index + 1, true); return }
    const quoteCode = q.quote.charCodeAt(q.quote.length - 1)
    if (q.quote.length === 1) {
      if (q.escape) q.escape = false
      else if (code === 92) q.escape = true
      else if (code === quoteCode) { q.close = index + 1; return }
    } else {
      if (q.escape) { q.escape = false; if (code === quoteCode) { q.close = index + 1; return } }
      else if (code === 92) q.escape = true
    }
    if (!q.checkedWord && space(code)) {
      q.checkedWord = true
      const match = readOwnerSecretAssignment(this.input.read(q.prefix, index + 1))
      if (match?.quote === q.quote && match.end === index - q.prefix) {
        q.partial = index
        this.mask(q.value, index)
      }
    }
  }
  finish() {
    while (this.mode === "quoted") this.resolveQuote(this.input.length, false)
    if (this.mode === "pending") this.resolvePending(this.input.length, false)
    if (this.mode === "trailing") this.resolveTrailing(this.input.length, null)
    if (this.mode === "slash") this.mask(this.slash, this.input.length)
    this.mode = "idle"; this.resetWord(); this.quote = null
  }
}

/** Per-context finite matcher state; source/view metadata belongs to its raw assembly. */
export class CodevalancheSecretTextStream {
  readonly view: SecretStreamView
  private readonly known: LiteralStage[] = []
  private readonly assignment: AssignmentStage
  private readonly bare: BareStage
  private readonly plainView: SecretStreamView
  private mode: "undecided" | "plain" | "json" | "json-safe" = "undecided"
  private lineStart = 0
  private publishedThrough = 0
  private jsonPrefixBlocked = false
  private grammar: CodevalancheSecretJsonPrefix | null = null
  private readonly jsonEdits: { start: number; end: number; readText: () => string }[] = []
  private output: string[] = []

  private readonly source: SecretStreamReader
  private readonly knownSecrets: readonly string[]
  constructor(source: SecretStreamReader, knownSecrets: readonly string[]) {
    this.source = source; this.knownSecrets = knownSecrets
    this.plainView = new SecretStreamView(source)
    let previous: SecretStreamReader = this.plainView
    // Bind the pipeline after constructing all stages; no key bytes are copied.
    for (const key of knownSecrets.filter(Boolean)) {
      const ordinal = this.known.length
      const stage = new LiteralStage(previous, key, (index, code) => this.afterKnown(ordinal + 1, index, code))
      this.known.push(stage); previous = stage.view
    }
    this.assignment = new AssignmentStage(previous, (index, code) => this.bare.push(index, code))
    this.bare = new BareStage(this.assignment.view, (_index, code) => { this.output.push(String.fromCharCode(code)) })
    this.view = this.bare.view
  }
  private afterKnown(ordinal: number, index: number, code: number) {
    if (ordinal < this.known.length) this.known[ordinal].push(index, code)
    else this.assignment.push(index, code)
  }
  private plain(index: number, code: number) {
    const output = this.plainView.reference(index, index + 1)
    this.afterKnown(0, output, code)
  }
  private publishInertJsonPrefix(end: number) {
    if (this.jsonPrefixBlocked || !this.grammar!.isTokenBoundary()) return
    const segment = this.source.read(this.publishedThrough, end)
    // A closed, unescaped token cannot be normalized by a later value. The
    // existing plain fallback must also leave it intact. Once a candidate is
    // ambiguous, keep its offsets and do not rescan the growing line here.
    if (segment.includes("\\") || segment.includes("=") || this.known.some(stage => stage.hasTrailingPrefix(segment)) || redactSecretLikePlainText(segment, { knownSecrets: this.knownSecrets }) !== segment) { this.jsonPrefixBlocked = true; return }
    this.output.push(segment); this.publishedThrough = end
  }
  push(start: number, text: string): string {
    for (let offset = 0; offset < text.length; offset += 1) {
      const index = start + offset, code = text.charCodeAt(offset)
      if (code === 10) { this.finishLine(index); this.output.push("\n"); this.lineStart = index + 1; this.publishedThrough = this.lineStart; this.jsonPrefixBlocked = false; this.mode = "undecided"; this.grammar = null; continue }
      if (this.mode === "undecided") {
        if (space(code)) {
          if (!this.knownSecrets.some(key => key && space(key.charCodeAt(0)))) { this.output.push(String.fromCharCode(code)); this.publishedThrough = index + 1 }
          continue
        }
        this.mode = code === 123 || code === 91 ? "json" : "plain"
        if (this.mode === "json") { this.grammar = new CodevalancheSecretJsonPrefix(this.source.jsonFrames ?? []); this.grammar.push(code); this.publishInertJsonPrefix(index + 1) }
        if (this.mode === "plain") for (let previous = this.publishedThrough; previous <= index; previous += 1) this.plain(previous, this.source.read(previous, previous + 1).charCodeAt(0))
      } else if (this.mode === "plain") this.plain(index, code)
      else if (!this.grammar!.push(code)) {
        this.grammar!.release(); this.grammar = null; this.mode = "plain"
        for (let previous = this.publishedThrough; previous <= index; previous += 1) this.plain(previous, this.source.read(previous, previous + 1).charCodeAt(0))
      } else if (this.mode === "json-safe") {
        if (!this.knownSecrets.some(key => key && space(key.charCodeAt(0)))) { this.output.push(String.fromCharCode(code)); this.publishedThrough = index + 1 }
      } else {
        this.publishInertJsonPrefix(index + 1)
        if (!this.grammar!.isComplete() || space(code)) continue
        const raw = this.source.read(this.lineStart, index + 1)
        // Once the root closes, future syntax failure can only change the plain
        // interpretation. Publish bytes only when both existing policies agree
        // and no known literal can straddle that boundary.
        const straddles = this.known.some(stage => stage.hasTrailingPrefix(raw))
        if (!straddles && redactSecretLikePlainText(raw, { knownSecrets: this.knownSecrets }) === raw && readOwnerSecretJsonChanges(raw, this.knownSecrets).text === raw) {
          this.output.push(raw.slice(this.publishedThrough - this.lineStart)); this.publishedThrough = index + 1; this.mode = "json-safe"
        }
      }
    }
    return this.drain()
  }
  private finishLine(end: number) {
    if (this.mode === "undecided") for (let index = this.publishedThrough; index < end; index += 1) this.plain(index, this.source.read(index, index + 1).charCodeAt(0))
    if (this.mode === "json" || this.mode === "json-safe") {
      const raw = this.source.read(this.lineStart, end)
      let valid = false
      try { JSON.parse(raw); valid = true } catch {}
      if (valid) {
        // Complete serialized lines use the real lexical string-value policy.
        const { text: projected, changes } = readOwnerSecretJsonChanges(raw, this.knownSecrets)
        this.output.push(projected.slice(this.publishedThrough - this.lineStart))
        const source = this.source, keys = this.knownSecrets
        for (const change of changes) {
          const start = this.lineStart + change.start, stop = this.lineStart + change.end
          this.jsonEdits.push({ start, end: stop, readText: () => JSON.stringify(redactSecretLikeJsonLines(JSON.parse(source.read(start, stop)), { knownSecrets: keys })) })
        }
      } else for (let index = this.publishedThrough; index < end; index += 1) this.plain(index, this.source.read(index, index + 1).charCodeAt(0))
    }
    for (const stage of this.known) stage.finish()
    this.assignment.finish(); this.bare.finish()
    this.grammar?.release(); this.grammar = null
  }
  finish(): string { this.finishLine(this.source.length); this.mode = "undecided"; this.lineStart = this.source.length; this.publishedThrough = this.lineStart; this.jsonPrefixBlocked = false; return this.drain() }
  edits() { return [...this.view.edits(), ...this.jsonEdits].sort((a, b) => a.start - b.start) }
  release() {
    for (const stage of this.known) stage.view.release()
    this.known.length = 0
    this.assignment.view.release(); this.bare.view.release(); this.plainView.release()
    this.jsonEdits.length = 0; this.output.length = 0
    this.grammar?.release(); this.grammar = null
  }
  private drain(): string { const text = this.output.join(""); this.output = []; return text }
}
