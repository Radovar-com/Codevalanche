import { getEnvironment } from '../../config/environment.ts'
/**
 * Attachments the AGENT produced.
 *
 * WHAT WAS MISSING. The exchange only ran one way. A file the user attached
 * became a chip with a preview; a file the agent WROTE became a line in a text
 * diff. "Open file" routed to the code editor, which answers
 * `workspace_file_unsupported` (422) for anything binary, and there was no
 * route in the product that served the bytes of a workspace file at all. So an
 * agent that produced a chart, a screenshot, a generated PDF or a report had no
 * way to hand it back: the user could see its NAME and nothing else.
 *
 * This module is the outbound half. It is deliberately narrow:
 *   - only files the run actually changed, only under the workspace root;
 *   - only a previewable allowlist, resolved from the file's own extension —
 *     never from anything a run could name;
 *   - summaries only, bounded by the same per-message cap user attachments
 *     already obey, so a 4,000-file refactor does not become 4,000 chips.
 *
 * The bytes are served by the produced-asset route, which resolves the path
 * through `resolveWorkspaceFilePath` — the SAME containment door every workspace
 * file read uses — so neither traversal nor a reparse point on ANY segment
 * between the root and the target can escape the project, and which refuses
 * secret/credential and internal state paths through the same predicate the
 * Files surface uses.
 *
 * The summaries below are a narrower, advisory pass: they only ever describe
 * paths a run reported changing, and the route re-derives physical truth before
 * a single byte is served.
 */

import { createHash } from "node:crypto"
import { lstatSync, mkdirSync } from "node:fs"
import fs from "node:fs/promises"
import { writeFileAtomicDurableSync } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "./schemas/shared.ts"
import {
  formatCodevalancheGeneratedImageFileName,
  readCodevalancheGeneratedImageEvidence,
  type CodevalancheGeneratedImageMimeType,
  type CodevalancheGeneratedImageRef,
} from "../../desktop/codevalancheDesktopHarnessSemanticEvent.ts"

/**
 * Extension → MIME for files the transcript will offer to open. Mirrors the
 * viewer's own capabilities (`CodevalancheStudioChatAttachmentPreviewDialog`
 * renders an image inline and everything else in a sandboxed iframe), so the
 * product never offers a preview it cannot draw.
 */
const CODEVALANCHE_WORKSPACE_PRODUCED_ATTACHMENT_MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/plain",
  ".json": "application/json",
}

const PRODUCED_ATTACHMENT_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

/** Bytes above this are named but not offered as a preview. */
export const CODEVALANCHE_WORKSPACE_PRODUCED_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024

export type CodevalancheWorkspaceProducedAttachment = {
  readonly id: string
  readonly fileName: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly kind: "image" | "document"
  readonly origin: "agent"
  /** A file the run wrote in the project, served by the produced-asset route. */
  readonly sourcePath?: string
  /** #200: an image the model generated, kept in the app's data folder and served by id. */
  readonly generatedImageId?: string
}

export function resolveCodevalancheWorkspaceProducedAttachmentMimeType(
  relativePath: string,
): string | null {
  const extension = /\.[^.\\/]+$/.exec(relativePath.trim().toLowerCase())?.[0] || ""
  return CODEVALANCHE_WORKSPACE_PRODUCED_ATTACHMENT_MIME_TYPES[extension] ?? null
}

/**
 * A run-produced path is only ever a workspace-relative path. Anything with a
 * drive letter, a leading separator, a `..` segment or a NUL is refused
 * outright — before the filesystem is touched.
 */
export function isSafeCodevalancheWorkspaceProducedAttachmentPath(relativePath: string): boolean {
  const value = relativePath.trim()
  if (!value || value.length > 1024) return false
  // A control character is never part of a real file name, and one in a
  // path would land in the header the asset route writes.
  if (value.split("").some((character) => character.charCodeAt(0) < 0x20)) return false
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false
  const segments = value.replace(/\\/g, "/").split("/")
  if (segments.some((segment) => segment === ".." || segment === "" || segment === ".")) return false
  return true
}

// #201 (13 Oct 2026): the persisted message caps an attachment id at 160
// characters and a file name at 240, and a run id alone is 68. Every changed
// path longer than ~82 characters therefore failed the WHOLE assistant row's
// validation, and the answer was never persisted -- 3 of the 6 runs that
// finished on the reference system that day, Claude and Codex alike, each retried
// forever. The readable id stays whenever it fits, so every row already
// written reads back unchanged; a longer one becomes a fixed-length hash of
// the same run and path, still stable across re-projections.
const PRODUCED_ATTACHMENT_ID_MAX_CHARS = 160
const PRODUCED_ATTACHMENT_FILE_NAME_MAX_CHARS = 240

export function buildCodevalancheWorkspaceProducedAttachmentId(runId: string, relativePath: string): string {
  const readable = `produced:${runId}:${relativePath}`
  if (readable.length <= PRODUCED_ATTACHMENT_ID_MAX_CHARS) return readable
  return `produced:${createHash("sha256").update(runId).update("\0").update(relativePath).digest("hex")}`
}

/** A Windows file name may reach 255 characters; the chip keeps its start and its extension. */
function boundProducedAttachmentFileName(fileName: string): string {
  if (fileName.length <= PRODUCED_ATTACHMENT_FILE_NAME_MAX_CHARS) return fileName
  const extension = path.extname(fileName).slice(0, 16)
  return `${fileName.slice(0, PRODUCED_ATTACHMENT_FILE_NAME_MAX_CHARS - extension.length - 1)}…${extension}`
}

/**
 * Turns the paths a run changed into the bounded chip summaries the transcript
 * shows on the assistant turn. A path that no longer exists, is not a plain
 * file, is not previewable, or is too large is simply not offered — the diff
 * still names it, so nothing disappears.
 */
export async function buildCodevalancheWorkspaceProducedAttachments(input: {
  workspaceRoot: string
  runId: string
  changedPaths: readonly string[]
  /** #200: the run's evidence; the images the model generated come first. */
  evidence?: readonly { kind?: unknown; content?: unknown }[] | null
  /** Tests only: where generated images are kept (default: the app's data folder). */
  generatedImageRoot?: string | null
  maxCount?: number
  stat?: (absolutePath: string) => Promise<{ isFile(): boolean; isSymbolicLink(): boolean; size: number }>
}): Promise<CodevalancheWorkspaceProducedAttachment[]> {
  const workspaceRoot = path.resolve(input.workspaceRoot)
  const maxCount = input.maxCount ?? CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT
  const lstat = input.stat ?? ((absolutePath: string) => fs.lstat(absolutePath))
  const produced: CodevalancheWorkspaceProducedAttachment[] = input.evidence
    ? buildCodevalancheGeneratedImageAttachments({
        evidence: input.evidence,
        root: input.generatedImageRoot === undefined ? resolveCodevalancheGeneratedImageStoreRoot() : input.generatedImageRoot,
        maxCount,
      })
    : []
  const seen = new Set<string>()

  for (const rawPath of input.changedPaths) {
    if (produced.length >= maxCount) break
    const relativePath = rawPath.trim().replace(/\\/g, "/")
    if (seen.has(relativePath)) continue
    if (!isSafeCodevalancheWorkspaceProducedAttachmentPath(relativePath)) continue
    const mimeType = resolveCodevalancheWorkspaceProducedAttachmentMimeType(relativePath)
    if (!mimeType) continue
    const absolutePath = path.resolve(workspaceRoot, relativePath)
    const relativeToRoot = path.relative(workspaceRoot, absolutePath)
    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) continue

    let stats: { isFile(): boolean; isSymbolicLink(): boolean; size: number }
    try {
      stats = await lstat(absolutePath)
    } catch {
      continue
    }
    if (stats.isSymbolicLink() || !stats.isFile()) continue
    if (stats.size <= 0 || stats.size > CODEVALANCHE_WORKSPACE_PRODUCED_ATTACHMENT_MAX_BYTES) continue

    seen.add(relativePath)
    produced.push({
      // Stable per run and path, so re-projecting the same turn does not
      // produce a second chip for the same file.
      id: buildCodevalancheWorkspaceProducedAttachmentId(input.runId, relativePath),
      fileName: boundProducedAttachmentFileName(path.basename(relativePath)),
      mimeType,
      sizeBytes: stats.size,
      kind: PRODUCED_ATTACHMENT_IMAGE_MIME_TYPES.has(mimeType) ? "image" : "document",
      origin: "agent",
      sourcePath: relativePath,
    })
  }
  return produced
}

// ---------------------------------------------------------------------------
// #200 (13 Oct 2026): IMAGES THE MODEL GENERATED.
//
// A Codex `imageGeneration` item carries its picture as base64, and nothing
// showed it: the run journaled the 3 MB string and the conversation drew the
// answer's words alone. The picture is kept ONCE, as a file in the app's own
// data folder -- never in the project, and never read from the `savedPath`
// Codex reports under its own home. Its name is the sha256 of its bytes, so
// keeping the same picture twice writes nothing, and the route serves it by
// that id alone: no path from any event ever reaches the filesystem. Only
// PNG, JPEG and WebP are kept, known by their first bytes, never by a type
// anyone named; the size has the produced-asset bound.
// ---------------------------------------------------------------------------

/** The folder under the app's data root. */
const CODEVALANCHE_GENERATED_IMAGE_DIRECTORY = "generated-images"

const CODEVALANCHE_GENERATED_IMAGE_MAX_BYTES = CODEVALANCHE_WORKSPACE_PRODUCED_ATTACHMENT_MAX_BYTES

const GENERATED_IMAGE_MAX_BASE64_CHARS = Math.ceil(CODEVALANCHE_GENERATED_IMAGE_MAX_BYTES / 3) * 4

const GENERATED_IMAGE_EXTENSIONS: Readonly<Record<CodevalancheGeneratedImageMimeType, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
}

export type CodevalancheGeneratedImageStoreResult =
  | { readonly ok: true; readonly ref: CodevalancheGeneratedImageRef }
  | { readonly ok: false; readonly reason: "not_configured" | "unreadable" | "too_large" | "unsupported_type" | "write_failed" }

/**
 * `<app data>/generated-images`, from the folder the shell names for the app's
 * data (`%APPDATA%\creator-desktop` installed; a profile folder in dev and
 * tests). App data only: no locator, no store -- never a guessed folder.
 */
export function resolveCodevalancheGeneratedImageStoreRoot(
  env: Readonly<Record<string, string | undefined>> = getEnvironment(),
): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(/*turbopackIgnore: true*/ path.resolve(/*turbopackIgnore: true*/ userDataDir), CODEVALANCHE_GENERATED_IMAGE_DIRECTORY)
}

/** The image type the bytes themselves say, by their magic numbers; null for anything else. */
function sniffCodevalancheGeneratedImageMimeType(bytes: Uint8Array): CodevalancheGeneratedImageMimeType | null {
  const startsWith = (offset: number, signature: readonly number[]) =>
    bytes.length >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value)
  if (startsWith(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
  if (startsWith(0, [0xff, 0xd8, 0xff])) return "image/jpeg"
  // "RIFF" <size> "WEBP"
  if (startsWith(0, [0x52, 0x49, 0x46, 0x46]) && startsWith(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp"
  return null
}

/**
 * Keeps one generated picture, from the base64 Codex sent. Synchronous on
 * purpose: the output batch writes its journal line in order, and the line
 * names the file, so the file is there before the line is. Total: a picture
 * that cannot be kept is a reason, never a throw.
 */
export function storeCodevalancheGeneratedImageSync(input: {
  base64: string
  root: string | null
}): CodevalancheGeneratedImageStoreResult {
  if (!input.root || !path.isAbsolute(input.root)) return { ok: false, reason: "not_configured" }
  const text = input.base64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/u, "")
  if (text.length > GENERATED_IMAGE_MAX_BASE64_CHARS) return { ok: false, reason: "too_large" }
  if (!text || text.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(text)) return { ok: false, reason: "unreadable" }
  const bytes = Buffer.from(text, "base64")
  if (bytes.length === 0) return { ok: false, reason: "unreadable" }
  if (bytes.length > CODEVALANCHE_GENERATED_IMAGE_MAX_BYTES) return { ok: false, reason: "too_large" }
  const mimeType = sniffCodevalancheGeneratedImageMimeType(bytes)
  if (!mimeType) return { ok: false, reason: "unsupported_type" }
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const target = path.join(/*turbopackIgnore: true*/ input.root, `${sha256}${GENERATED_IMAGE_EXTENSIONS[mimeType]}`)
  try {
    mkdirSync(/*turbopackIgnore: true*/ input.root, { recursive: true })
    // Named by its own hash: a plain file of the same size is this picture already.
    if (readPlainFileSize(target) !== bytes.length) writeFileAtomicDurableSync(/*turbopackIgnore: true*/ target, bytes)
  } catch {
    return { ok: false, reason: "write_failed" }
  }
  return { ok: true, ref: { id: sha256, mimeType, sizeBytes: bytes.length, sha256 } }
}

function readPlainFileSize(absolutePath: string): number | null {
  try {
    const stats = lstatSync(/*turbopackIgnore: true*/ absolutePath)
    return stats.isFile() && !stats.isSymbolicLink() ? stats.size : null
  } catch {
    return null
  }
}

/**
 * The pictures a run generated, as the turn's attachments, in the order the
 * model made them. A journal written before #200 still carries the base64:
 * that picture is kept now, once, so an old run's turn shows it too when it is
 * written. Total: a picture that cannot be kept is left out, never a throw.
 */
function buildCodevalancheGeneratedImageAttachments(input: {
  evidence: readonly { kind?: unknown; content?: unknown }[]
  root: string | null
  maxCount?: number
}): CodevalancheWorkspaceProducedAttachment[] {
  const maxCount = input.maxCount ?? CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT
  const attachments: CodevalancheWorkspaceProducedAttachment[] = []
  const seen = new Set<string>()
  for (const evidence of input.evidence) {
    if (attachments.length >= maxCount) break
    if (evidence?.kind !== "stream_json" || typeof evidence.content !== "string") continue
    const item = readCodevalancheGeneratedImageEvidence(evidence.content)
    if (!item || item.status !== "completed") continue
    let ref = item.image
    if (!ref && item.inlineResult) {
      const stored = storeCodevalancheGeneratedImageSync({ base64: item.inlineResult, root: input.root })
      ref = stored.ok ? stored.ref : null
    }
    if (!ref || seen.has(ref.id)) continue
    seen.add(ref.id)
    attachments.push({
      id: `generated:${ref.id}`,
      fileName: formatCodevalancheGeneratedImageFileName(ref),
      mimeType: ref.mimeType,
      sizeBytes: ref.sizeBytes,
      kind: "image",
      origin: "agent",
      generatedImageId: ref.id,
    })
  }
  return attachments
}
