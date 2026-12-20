import type { CodevalancheAgentRunStepKind, CodevalancheAgentRunStepOutput } from "./codevalancheAgentRunStepModel.ts"
import { CODEVALANCHE_AGENT_RUN_STEP_LIMITS } from "./codevalancheAgentRunStepModel.ts"
import {
  ANSI_ESCAPE_PATTERN,
  CONTROL_CHARACTER_PATTERN,
  redactStepText,
  stripRoot,
} from "./codevalancheAgentRunStepText.ts"

type OutputMode = "tail" | "head"

export type OutputBuffer = {
  mode: OutputMode
  lines: string[]
  partial: string
  partialOverflow: boolean
  pendingCarriageReturn: boolean
  omitted: number
}

// Built from raw text, as `codevalancheAgentErrorPresentation.ts` builds its
// own: terminal output is exactly where control characters are expected.
/**
 * Commands that print environment values. Their output is never shown, whatever
 * the redaction would have caught, because a value's shape says nothing about
 * whether it is a secret.
 */
const ENVIRONMENT_DUMP_COMMAND_PATTERN =
  /^(?:env|printenv(?:\s+\S+)?|set|export(?:\s+-p)?|declare\s+-x|(?:get-childitem|gci|dir|ls|get-item|gi)\s+(?:-path\s+)?['"]?env:.*|\$env:[a-z_][a-z0-9_]*|\[environment\]::getenvironmentvariables?\(.*)$/iu

const ENVIRONMENT_FILE_PATTERN = /(?:^|[\s'"=\\/])\.env(?:\.[\w.-]+)?(?=$|[\s'"`;|&)])/iu

/** A command that prints one variable (`echo $env:KEY`, `echo %KEY%`) or reads the environment from code. */
const ENVIRONMENT_READ_PATTERN =
  /^(?:echo|write-output|write-host|printf|print)\b.*(?:\$env:|\$\{?[a-z_][a-z0-9_]*|%[a-z_][a-z0-9_]*%)|process\.env\b|os\.environ\b|\bgetenv\s*\(|\[environment\]::getenvironmentvariable/iu

export function outputModeFor(kind: CodevalancheAgentRunStepKind): OutputMode {
  // A diff and a file read make sense from their top; a command's last lines
  // are the ones that say how it ended.
  return kind === "file_edit" || kind === "file_read" ? "head" : "tail"
}

// ── environment values ───────────────────────────────────────────────────

/** True when a command prints environment values or reads an environment file. */
export function isEnvironmentValueCommand(command: string): boolean {
  const text = command.trim()
  if (!text) return false
  if (ENVIRONMENT_FILE_PATTERN.test(text)) return true
  return text
    .split(/&&|\|\||;|\|/u)
    .map((part) => part.trim())
    .some((part) => {
      const searchesSource = /^(?:(?:grep|egrep|fgrep|rg|ag|ack|findstr|select-string|sls)\b|git\s+grep\b)/iu.test(part)
      return ENVIRONMENT_DUMP_COMMAND_PATTERN.test(part) || (!searchesSource && ENVIRONMENT_READ_PATTERN.test(part))
    })
}

export function isEnvironmentFilePath(path: string): boolean {
  const base = path.trim().split(/[\\/]/u).pop() ?? ""
  return /^\.env(?:\..*)?$/iu.test(base) || /\.env$/iu.test(base)
}

// ── output ───────────────────────────────────────────────────────────────

export function createOutputBuffer(mode: OutputMode): OutputBuffer {
  return { mode, lines: [], partial: "", partialOverflow: false, pendingCarriageReturn: false, omitted: 0 }
}

/**
 * Appends streamed text, keeping only what a row can show. A huge chunk in
 * tail mode is cut to its end first (its lines are counted, not split), so one
 * 5 MB install log costs a scan, not an array of a hundred thousand lines.
 */
export function appendOutputText(buffer: OutputBuffer, text: string) {
  if (!text) return
  const limits = CODEVALANCHE_AGENT_RUN_STEP_LIMITS
  let chunk = text
  if (buffer.pendingCarriageReturn) {
    buffer.pendingCarriageReturn = false
    // A lone carriage return redraws the line (a progress bar); CR LF ends it.
    if (chunk[0] !== "\n") buffer.partial = ""
  }
  if (buffer.mode === "head" && buffer.lines.length >= limits.outputLines) {
    buffer.omitted += countNewlines(chunk, 0, chunk.length)
    return
  }
  const keepChars = (limits.outputLines + 2) * (limits.lineChars + 2)
  if (buffer.mode === "tail" && chunk.length > keepChars * 2) {
    const cut = chunk.lastIndexOf("\n", chunk.length - keepChars)
    if (cut > 0) {
      // Everything up to `cut` is complete lines that can never be shown: the
      // partial line in the buffer plus every newline before the cut.
      buffer.omitted += countNewlines(chunk, 0, cut + 1) + buffer.lines.length
      buffer.lines = []
      buffer.partial = ""
      buffer.partialOverflow = false
      chunk = chunk.slice(cut + 1)
    }
  }
  const segments = chunk.split("\n")
  for (let index = 0; index < segments.length; index += 1) {
    if (index > 0) commitLine(buffer)
    let segment = segments[index]!
    if (segment.endsWith("\r")) {
      if (index === segments.length - 1) buffer.pendingCarriageReturn = true
      segment = segment.slice(0, -1)
    }
    const carriageReturn = segment.lastIndexOf("\r")
    if (carriageReturn >= 0) {
      buffer.partial = ""
      buffer.partialOverflow = false
      segment = segment.slice(carriageReturn + 1)
    }
    appendPartial(buffer, segment)
  }
}

function appendPartial(buffer: OutputBuffer, text: string) {
  if (!text) return
  const room = CODEVALANCHE_AGENT_RUN_STEP_LIMITS.lineChars * 2 - buffer.partial.length
  if (room <= 0) {
    buffer.partialOverflow = true
    return
  }
  if (text.length > room) buffer.partialOverflow = true
  buffer.partial += text.slice(0, Math.max(0, room))
}

function commitLine(buffer: OutputBuffer) {
  const limits = CODEVALANCHE_AGENT_RUN_STEP_LIMITS
  const line = finishLine(buffer.partial, buffer.partialOverflow)
  buffer.partial = ""
  buffer.partialOverflow = false
  if (buffer.mode === "head") {
    if (buffer.lines.length < limits.outputLines) buffer.lines.push(line)
    else buffer.omitted += 1
    return
  }
  buffer.lines.push(line)
  if (buffer.lines.length > limits.outputLines) {
    buffer.lines.shift()
    buffer.omitted += 1
  }
}

function finishLine(text: string, overflow: boolean): string {
  const limit = CODEVALANCHE_AGENT_RUN_STEP_LIMITS.lineChars
  const clean = text.replace(ANSI_ESCAPE_PATTERN, "").replace(CONTROL_CHARACTER_PATTERN, "")
  return clean.length > limit || overflow ? `${clean.slice(0, limit).trimEnd()}…` : clean
}

export function presentOutput(buffer: OutputBuffer, rootPattern: RegExp | null): CodevalancheAgentRunStepOutput | null {
  const limits = CODEVALANCHE_AGENT_RUN_STEP_LIMITS
  const lines = [...buffer.lines]
  let omitted = buffer.omitted
  if (buffer.partial) {
    const partial = finishLine(buffer.partial, buffer.partialOverflow)
    if (buffer.mode === "tail") {
      lines.push(partial)
      if (lines.length > limits.outputLines) {
        lines.shift()
        omitted += 1
      }
    } else if (lines.length < limits.outputLines) {
      lines.push(partial)
    } else {
      omitted += 1
    }
  }
  // Blank lines at either end say nothing and cost a row each.
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop()
  while (lines.length > 0 && !lines[0]!.trim()) lines.shift()
  if (lines.length === 0) return null
  return {
    lines: lines.map((line) => redactStepText(stripRoot(line, rootPattern))),
    omittedLineCount: omitted,
    omitted: buffer.mode === "tail" ? "before" : "after",
  }
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0
  let index = text.indexOf("\n", from)
  while (index >= 0 && index < to) {
    count += 1
    index = text.indexOf("\n", index + 1)
  }
  return count
}
