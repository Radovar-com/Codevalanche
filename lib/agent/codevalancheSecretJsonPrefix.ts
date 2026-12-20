/** Incremental JSON syntax recognizer. Numeric tokens are never parsed or rewritten. */
export class CodevalancheSecretJsonPrefix {
  private token: "none" | "string" | "number" | "literal" = "none"
  private stringKey = false
  private escape = false
  private unicode = 0
  private number = ""
  private literal = ""
  private literalAt = 0
  private complete = false
  private readonly frames: { object: boolean; state: number }[]
  constructor(frames: { object: boolean; state: number }[]) { this.frames = frames; frames.length = 0 }
  private valueDone() {
    const frame = this.frames.at(-1)
    if (frame) frame.state = 4
    else this.complete = true
  }
  push(code: number): boolean {
    const char = String.fromCharCode(code), whitespace = code === 32 || code === 9 || code === 13 || code === 10
    if (this.token === "string") {
      if (this.unicode) { if (!/[0-9a-f]/i.test(char)) return false; this.unicode -= 1; return true }
      if (this.escape) {
        this.escape = false
        if (char === "u") this.unicode = 4
        else if (!'"\\/bfnrt'.includes(char)) return false
        return true
      }
      if (code < 32) return false
      if (code === 92) this.escape = true
      else if (code === 34) {
        this.token = "none"
        if (this.stringKey) this.frames.at(-1)!.state = 2
        else this.valueDone()
      }
      return true
    }
    if (this.token === "literal") {
      if (char !== this.literal[this.literalAt++]) return false
      if (this.literalAt === this.literal.length) { this.token = "none"; this.valueDone() }
      return true
    }
    if (this.token === "number") {
      const digit = code >= 48 && code <= 57
      if (this.number === "sign") { if (!digit) return false; this.number = code === 48 ? "zero" : "integer"; return true }
      if (this.number === "zero" && digit) return false
      if ((this.number === "integer" || this.number === "fraction" || this.number === "exp-digits") && digit) return true
      if ((this.number === "zero" || this.number === "integer") && code === 46) { this.number = "dot"; return true }
      if (["zero", "integer", "fraction"].includes(this.number) && (code === 101 || code === 69)) { this.number = "exp"; return true }
      if (this.number === "exp" && (code === 43 || code === 45)) { this.number = "exp-sign"; return true }
      if (["dot", "exp", "exp-sign"].includes(this.number)) { if (!digit) return false; this.number = this.number === "dot" ? "fraction" : "exp-digits"; return true }
      this.token = "none"; this.valueDone()
      return this.push(code)
    }
    if (whitespace) return true
    const frame = this.frames.at(-1)
    if (frame?.object && (frame.state === 0 || frame.state === 1)) {
      if (code === 125 && frame.state === 0) { this.frames.pop(); this.valueDone(); return true }
      if (code !== 34) return false
      this.stringKey = true; this.token = "string"; return true
    }
    if (frame?.object && frame.state === 2) { if (code !== 58) return false; frame.state = 3; return true }
    if (frame?.state === 4) {
      if (code === 44) { frame.state = 1; return true }
      if (code !== (frame.object ? 125 : 93)) return false
      this.frames.pop(); this.valueDone(); return true
    }
    if (frame && !frame.object && frame.state === 0 && code === 93) { this.frames.pop(); this.valueDone(); return true }
    if (!frame && this.complete) return false
    if (code === 123 || code === 91) { this.frames.push({ object: code === 123, state: 0 }); return true }
    if (code === 34) { this.stringKey = false; this.token = "string"; return true }
    if (code === 45 || code >= 48 && code <= 57) { this.token = "number"; this.number = code === 45 ? "sign" : code === 48 ? "zero" : "integer"; return true }
    if (code === 116 || code === 102 || code === 110) { this.token = "literal"; this.literal = code === 116 ? "true" : code === 102 ? "false" : "null"; this.literalAt = 1; return true }
    return false
  }
  isComplete() { return this.complete }
  isTokenBoundary() { return this.token === "none" }
  release() { this.frames.length = 0 }
}
