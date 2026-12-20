import { getEnvironment } from '../config/environment.ts'
import { randomUUID } from "node:crypto"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import { writeScratchFile } from "../../desktop/bridge/durable-file-io.mjs"
import os from "node:os"
import path from "node:path"

import { isCodevalancheFeatureRemotelyDisabled } from "./codevalancheDesktopRemoteKillSwitch.ts"

/**
 * W6 item 8 (feature id `toolOutputSpill`): a very large answer of one of OUR
 * tools goes to a file; the model gets a preview, the path and a marker.
 *
 * WHICH TOOLS. Only the tools Codevalanche itself serves to a model through
 * its MCP server / app-server tool offer: Computer Use, the built-in browser
 * and the product's preview. (There is no Codevalanche terminal tool: a
 * terminal the model uses is the native harness's own.) Peer-agent answers are
 * another agent's words and are left alone too.
 *
 * WHICH TOOLS NEVER. The native harnesses' own tool output (Bash, Read, ...) is
 * theirs: nothing here sees it, and nothing here may ever truncate it.
 *
 * WHAT IS CUT. Only `text` parts longer than the family's threshold. Images
 * (screenshots, base64) and every part at or under the threshold are returned
 * byte for byte. When the file cannot be written the original answer goes
 * through unchanged: a spill that fails must never lose data.
 *
 * WHAT THE MODEL SEES. head + tail of the text (so an untrusted-data envelope
 * keeps both its opening and closing marker lines) with, between them, one
 * marker line giving the total size and the path of the full text. The model
 * reads the file with its own file tools.
 *
 * Disabled remotely (`toolOutputSpill`): the previous behaviour, every answer
 * whole.
 */

export const CODEVALANCHE_TOOL_OUTPUT_SPILL_FEATURE_ID = "toolOutputSpill"

export type CodevalancheToolOutputFamily = "computer_use" | "browser" | "preview"

/**
 * Per-family threshold in UTF-16 characters of ONE text part. Generous on
 * purpose: Claude Code itself accepts about 25k tokens (~100k characters) from
 * an MCP tool before warning, and a page's text or a preview log of that size
 * is still useful in context. Above it the file is the better place.
 */
export const CODEVALANCHE_TOOL_OUTPUT_SPILL_THRESHOLDS: Readonly<Record<CodevalancheToolOutputFamily, number>> = {
  computer_use: 100_000,
  browser: 100_000,
  preview: 100_000,
}

/** Characters kept at the start / end of a spilled text. */
export const CODEVALANCHE_TOOL_OUTPUT_SPILL_HEAD_CHARS = 8_000
export const CODEVALANCHE_TOOL_OUTPUT_SPILL_TAIL_CHARS = 4_000

/** Spill files of runs older than this are removed on the next spill. */
const SPILL_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

export type CodevalancheToolOutputSpillContext = Readonly<{
  family: CodevalancheToolOutputFamily
  tool: string
  runId: string
  /** Test seam; production leaves it out and the kill switch decides. */
  disabled?: boolean
  /** Test seam: directory for the run's spill files. */
  directory?: string
  /** Test seam: threshold override. */
  threshold?: number
  env?: NodeJS.ProcessEnv
}>

export function resolveCodevalancheToolOutputSpillRoot(env: NodeJS.ProcessEnv = getEnvironment()): string {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  const base = userDataDir && path.isAbsolute(userDataDir) ? path.resolve(userDataDir) : path.join(os.tmpdir(), "codevalanche")
  return path.join(/*turbopackIgnore: true*/ base, "tool-output")
}

function safeSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 80)
  return cleaned && !/^\.+$/u.test(cleaned) ? cleaned : fallback
}

/** Cuts on a code-point boundary: never leaves half of a surrogate pair. */
function headOf(text: string, count: number): string {
  let end = Math.min(count, text.length)
  const last = text.charCodeAt(end - 1)
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function tailOf(text: string, count: number): string {
  let start = Math.max(0, text.length - count)
  const first = text.charCodeAt(start)
  if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start += 1
  return text.slice(start)
}

/** The text the model gets instead of `text`, once the full text lives at `filePath`. */
export function buildCodevalancheToolOutputSpillPreview(text: string, filePath: string): string {
  const head = headOf(text, CODEVALANCHE_TOOL_OUTPUT_SPILL_HEAD_CHARS)
  const tail = tailOf(text, CODEVALANCHE_TOOL_OUTPUT_SPILL_TAIL_CHARS)
  const omitted = Math.max(0, text.length - head.length - tail.length)
  const bytes = Buffer.byteLength(text, "utf8")
  const marker = `[Codevalanche: TRUNCATED tool output. The full result is ${text.length} characters (${bytes} bytes); `
    + `the first ${head.length} and the last ${tail.length} characters are shown here and ${omitted} characters in between are omitted. `
    + `The complete text is saved at: ${filePath}]`
  return `${head}\n${marker}\n${tail}`
}

async function pruneOldSpillRuns(root: string, keepRunDirectory: string): Promise<void> {
  try {
    const now = Date.now()
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = path.join(/*turbopackIgnore: true*/ root, entry.name)
      if (full === keepRunDirectory) continue
      try {
        const info = await stat(full)
        if (now - info.mtimeMs > SPILL_RETENTION_MS) await rm(full, { recursive: true, force: true })
      } catch { /* one unreadable entry never stops the others */ }
    }
  } catch { /* nothing to prune */ }
}

let pruned = false

async function spillText(text: string, context: CodevalancheToolOutputSpillContext): Promise<string> {
  const threshold = context.threshold ?? CODEVALANCHE_TOOL_OUTPUT_SPILL_THRESHOLDS[context.family]
  if (text.length <= threshold) return text
  try {
    const root = resolveCodevalancheToolOutputSpillRoot(context.env)
    const directory = context.directory ?? path.join(/*turbopackIgnore: true*/ root, safeSegment(context.runId, "run"))
    await mkdir(directory, { recursive: true })
    const filePath = path.join(/*turbopackIgnore: true*/ directory, `${safeSegment(context.tool, "tool")}-${Date.now()}-${randomUUID().slice(0, 8)}.txt`)
    await writeScratchFile(filePath, text, { encoding: "utf8", mode: 0o600 })
    if (!pruned && !context.directory) {
      pruned = true
      void pruneOldSpillRuns(root, directory)
    }
    return buildCodevalancheToolOutputSpillPreview(text, filePath)
  } catch {
    return text
  }
}

type TextPart = { type: string; text?: unknown }

/**
 * Applies the spill to a projected tool result. Accepts the MCP shape
 * (`content: [{type:"text"}|{type:"image"}]`) and the Codex shape
 * (`contentItems: [{type:"inputText"}|{type:"inputImage"}]`). Returns the same
 * object when nothing was cut.
 */
export async function spillCodevalancheToolOutput<T extends Record<string, unknown>>(
  result: T,
  context: CodevalancheToolOutputSpillContext,
): Promise<T> {
  const disabled = context.disabled ?? isCodevalancheFeatureRemotelyDisabled(CODEVALANCHE_TOOL_OUTPUT_SPILL_FEATURE_ID, context.env)
  if (disabled) return result
  let next: Record<string, unknown> = result
  for (const [key, textType] of [["content", "text"], ["contentItems", "inputText"]] as const) {
    const parts = result[key]
    if (!Array.isArray(parts)) continue
    let changed = false
    const out: unknown[] = []
    for (const part of parts as TextPart[]) {
      if (part && part.type === textType && typeof part.text === "string") {
        const text = await spillText(part.text, context)
        if (text !== part.text) { changed = true; out.push({ ...part, text }); continue }
      }
      out.push(part)
    }
    if (changed) next = { ...next, [key]: out }
  }
  return next as T
}
