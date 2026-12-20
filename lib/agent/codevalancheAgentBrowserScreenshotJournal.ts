import { createHash } from "node:crypto"
import { isRecord } from "../isRecord.ts"

/**
 * Lot E — E5-J (Q89): a browser screenshot reaches the model whole, and the
 * run's record and live stream without its picture.
 *
 * WHY. The picture the agent asked for (`browser_screenshot`, at most 1.5 MiB
 * of PNG, ~2 MiB of base64) comes back into the run a second time: Codex
 * echoes a dynamic tool's `contentItems` in `item/completed`, Claude Code
 * prints the tool result in its stream-json, and every line a harness prints
 * is appended to the journal as `tool.stdout` and/or `evidence.added` — twice
 * per picture on the Codex path — and pushed to the Studio's live stream, whose
 * frame limit is 1 MiB (`CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT`):
 * one picture over ~0.75 MiB turned the frame into a "lagged" replay.
 *
 * HOW IT IS IDENTIFIED. By the tool, not by the look of the data: when
 * `browser_screenshot` returns a picture (`executeCodevalancheBrowserTool`),
 * the picture is remembered here by the hash of its base64 text. Where a
 * harness line enters the run owner (`createStreamEmitter`, stdout and
 * evidence), every PNG base64 run in it is hashed and, only when it is one of
 * those pictures, replaced with a placeholder naming its type, size, pixel
 * size, sha256 and the tool call it answers. Any image nobody remembered is
 * journaled exactly as before. CU-W09 (M-CU::F08): a Computer Use observation
 * picture is remembered the same way when it is projected into the
 * model-facing tool result (`projectCodevalancheComputerUse*Result`), so its
 * Codex/Claude structured and raw echoes are journaled as a reference too.
 *
 * Only the COPIES are touched. What the harness gave the model is the tool's
 * own answer, which this module never sees or changes.
 */

/** The tool whose pictures are remembered. */
const CODEVALANCHE_BROWSER_SCREENSHOT_TOOL = "browser_screenshot"

/** Base64 of the eight PNG signature bytes: where every remembered picture starts. */
const PNG_BASE64_SIGNATURE = "iVBORw0KGgo"

/** A few hundred pictures of any run in progress, and nothing that grows without bound. */
const MAX_REMEMBERED_SCREENSHOTS = 256

type RememberedScreenshot = {
  /** The tool whose answer carried the picture; named in the placeholder. */
  readonly tool: string
  readonly mimeType: string
  readonly bytes: number
  readonly width: number | null
  readonly height: number | null
  /** sha256 of the PNG bytes, the value the placeholder names. */
  readonly sha256: string
}

/** Keyed by the sha256 of the base64 TEXT, which is what a line carries. */
const globalJournal = globalThis as typeof globalThis & {
  __codevalancheBrowserScreenshotJournal?: Map<string, RememberedScreenshot>
}
const remembered = globalJournal.__codevalancheBrowserScreenshotJournal ??= new Map()

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function readPixelSize(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null
}

/**
 * Called with every picture `browser_screenshot` returns to a run, before the
 * harness can print it anywhere.
 */
export function rememberCodevalancheBrowserScreenshotForJournal(input: {
  /** Defaults to `browser_screenshot`; Computer Use passes its own label. */
  tool?: string
  mimeType: string
  dataBase64: string
  width?: unknown
  height?: unknown
}): void {
  if (!input.dataBase64.startsWith(PNG_BASE64_SIGNATURE)) return
  const key = hashText(input.dataBase64)
  const bytes = Buffer.from(input.dataBase64, "base64")
  remembered.delete(key)
  remembered.set(key, {
    tool: input.tool && /^[A-Za-z0-9_.:-]{1,80}$/u.test(input.tool) ? input.tool : CODEVALANCHE_BROWSER_SCREENSHOT_TOOL,
    mimeType: input.mimeType,
    bytes: bytes.length,
    width: readPixelSize(input.width),
    height: readPixelSize(input.height),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  })
  while (remembered.size > MAX_REMEMBERED_SCREENSHOTS) {
    const oldest = remembered.keys().next().value
    if (oldest === undefined) break
    remembered.delete(oldest)
  }
}

/** Test seam: forget every remembered picture. */
export function resetCodevalancheBrowserScreenshotJournalForTesting(): void {
  remembered.clear()
}

type FoundRun = { readonly start: number; readonly end: number; readonly screenshot: RememberedScreenshot }

function isBase64Code(code: number): boolean {
  return (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || (code >= 48 && code <= 57) // 0-9
    || code === 43 || code === 47 || code === 61 // + / =
}

/** Every remembered picture in `text`, as base64 runs. */
function findRememberedRuns(text: string): FoundRun[] {
  const found: FoundRun[] = []
  let from = 0
  while (from < text.length) {
    const start = text.indexOf(PNG_BASE64_SIGNATURE, from)
    if (start < 0) break
    let end = start + PNG_BASE64_SIGNATURE.length
    while (end < text.length && isBase64Code(text.charCodeAt(end))) end += 1
    const screenshot = remembered.get(hashText(text.slice(start, end)))
    if (screenshot) found.push({ start, end, screenshot })
    from = end
  }
  return found
}

/** The words that stand in for one picture: plain ASCII, safe inside any JSON string. */
function describeCodevalancheOmittedBrowserScreenshot(
  screenshot: RememberedScreenshot,
  toolCallId: string | null,
): string {
  const size = screenshot.width !== null && screenshot.height !== null ? `${screenshot.width}x${screenshot.height}` : "unknown size"
  const call = toolCallId && /^[A-Za-z0-9_.:-]{1,200}$/u.test(toolCallId) ? toolCallId : "unknown"
  return `[${screenshot.tool} image omitted: ${screenshot.mimeType}, ${screenshot.bytes} bytes, ${size}, sha256=${screenshot.sha256}, toolCall=${call}]`
}

function replaceRuns(text: string, toolCallId: string | null): string {
  const found = findRememberedRuns(text)
  if (found.length === 0) return text
  let rewritten = ""
  let at = 0
  for (const run of found) {
    rewritten += text.slice(at, run.start) + describeCodevalancheOmittedBrowserScreenshot(run.screenshot, toolCallId)
    at = run.end
  }
  return rewritten + text.slice(at)
}

/**
 * The tool call an object belongs to: Claude Code's `tool_use_id` on a tool
 * result, a Codex dynamic tool call's item `id`, or a `callId`.
 */
function readToolCallId(value: Record<string, unknown>): string | null {
  if (typeof value.tool_use_id === "string") return value.tool_use_id
  if (typeof value.callId === "string") return value.callId
  if (value.type === "dynamicToolCall" && typeof value.id === "string") return value.id
  return null
}

function rewriteJson(value: unknown, toolCallId: string | null): unknown {
  if (typeof value === "string") return value.includes(PNG_BASE64_SIGNATURE) ? replaceRuns(value, toolCallId) : value
  if (Array.isArray(value)) return value.map((entry) => rewriteJson(entry, toolCallId))
  if (!isRecord(value)) return value
  const ownCallId = readToolCallId(value) ?? toolCallId
  const rewritten: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) rewritten[key] = rewriteJson(entry, ownCallId)
  return rewritten
}

/**
 * A harness line with every remembered browser screenshot replaced by its
 * placeholder, or the same string when it carries none. A line that is one
 * JSON value keeps being one (and names the tool call); anything else has the
 * pictures replaced in place.
 */
export function omitCodevalancheBrowserScreenshotImageData(text: string): string {
  if (remembered.size === 0 || !text.includes(PNG_BASE64_SIGNATURE)) return text
  if (findRememberedRuns(text).length === 0) return text
  const body = text.trimEnd()
  const trailing = text.slice(body.length)
  try {
    return `${JSON.stringify(rewriteJson(JSON.parse(body), null))}${trailing}`
  } catch {
    return replaceRuns(text, null)
  }
}
