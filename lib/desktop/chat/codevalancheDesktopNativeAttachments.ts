import { createHash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import fs from "node:fs/promises"
import { createExclusiveFile, moveEntry } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import { normalizeExternalAgentAttachmentIdentity } from "../../agent/codevalancheAgentProviderInputNormalization.ts"
import type { AcceptedAttachmentReference } from "../../agent/codevalancheAcceptedAttachmentSnapshot.ts"
import { matchesCodevalancheAcceptedAttachmentMaterial } from "../../agent/codevalancheAcceptedAttachmentIntegrity.ts"
import {
  CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT,
  CODEVALANCHE_NATIVE_ATTACHMENTS_UNCONFIRMED_FORMAT,
  type CodevalancheNativeAttachmentsOutcomeFormat,
} from "../../agent/codevalancheNativeAttachmentOutcome.ts"
import {
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES,
  CodevalancheWorkspaceChatAttachmentError,
  resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun,
} from "../../codevalanche/workspace/workspaceChatAttachmentsCore.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from
  "../../codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { prepareContainedWriteUnderRoot } from "../../codevalanche/workspace/workspaceStoreFileTree.ts"

const NATIVE_ATTACHMENTS_RELATIVE_ROOT = ".creator/chat-attachments/native"
const NATIVE_ATTACHMENT_RUN_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const NATIVE_ATTACHMENT_RUN_TTL_MS = 7 * 24 * 60 * 60 * 1000

export type CodevalancheDesktopNativeAttachmentErrorCode =
  | "invalid_attachment"
  | "attachment_not_found"
  | "attachment_already_consumed"
  | "attachment_mime_extension_mismatch"
  | "attachment_size_mismatch"
  | "attachment_target_escape"
  | "attachment_byte_verification_failed"

export class CodevalancheDesktopNativeAttachmentError extends Error {
  readonly code: CodevalancheDesktopNativeAttachmentErrorCode

  constructor(message: string, code: CodevalancheDesktopNativeAttachmentErrorCode) {
    super(message)
    this.name = "CodevalancheDesktopNativeAttachmentError"
    this.code = code
  }
}

export type CodevalancheDesktopNativeAttachment = {
  id: string
  fileName: string
  mimeType: string
  sizeBytes: number
  kind: "image" | "document"
  absolutePath: string
  workspaceRelativePath: string
}

/**
 * Resolves trusted attachment IDs into verified, run-bound files that native
 * providers can read directly from the real workspace. Every check fails
 * closed before a provider is started: identity bounds, batch/ownership,
 * MIME allowlist, extension/MIME agreement, stored-size agreement, workspace
 * containment (no traversal, no link components) and post-write byte
 * identity. Codevalanche-managed workspaces materialize below their own metadata
 * root. Adopted workspaces resolve into a registry sidecar outside the
 * external project, which therefore remains byte-identical and Git-read-only.
 */
export async function materializeCodevalancheDesktopNativeAttachments(input: {
  workspaceRoot: string
  runId: string
  attachmentBatchId?: string | null
  attachmentIds?: string[] | null
  /** Content constraint from the server's authorized accepted snapshot; never a grant. */
  expectedAttachments?: readonly AcceptedAttachmentReference[]
}): Promise<CodevalancheDesktopNativeAttachment[]> {
  const expected = input.expectedAttachments?.map(reference => Object.freeze({ ...reference }))
  let identity: { attachmentBatchId: string; attachmentIds: string[] }
  try {
    identity = normalizeExternalAgentAttachmentIdentity({
      attachmentBatchId: input.attachmentBatchId ?? undefined,
      attachmentIds: input.attachmentIds ?? undefined,
    })
  } catch (error) {
    throw new CodevalancheDesktopNativeAttachmentError(
      error instanceof Error ? error.message : "Attachment identity is invalid.",
      "invalid_attachment",
    )
  }
  if (identity.attachmentIds.length === 0) {
    if (expected?.length) throw new CodevalancheDesktopNativeAttachmentError("Accepted attachments are missing.", "attachment_byte_verification_failed")
    return []
  }

  const runId = input.runId.trim()
  if (!NATIVE_ATTACHMENT_RUN_ID_PATTERN.test(runId)) {
    throw new CodevalancheDesktopNativeAttachmentError(
      "Native attachment materialization requires a safe run id.",
      "invalid_attachment",
    )
  }
  const workspaceRoot = path.resolve(input.workspaceRoot)

  let resolved: Awaited<ReturnType<typeof resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun>>
  try {
    resolved = await resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun({
      workspaceRoot,
      batchId: identity.attachmentBatchId || null,
      attachmentIds: identity.attachmentIds,
      runId,
      ...(expected ? { consume: false, expectedAttachments: expected } : {}),
    })
  } catch (error) {
    if (error instanceof CodevalancheWorkspaceChatAttachmentError) {
      throw new CodevalancheDesktopNativeAttachmentError(
        error.message,
        error.code === "parse_error" ? "invalid_attachment" : error.code,
      )
    }
    throw error
  }

  if (expected) assertCodevalancheNativeAcceptedAttachmentConstraints(resolved, expected)

  await collectExpiredCodevalancheDesktopNativeAttachmentRuns({
    workspaceRoot,
    keepRunIds: [runId],
  }).catch(() => ({ deletedRunIds: [] }))

  const runRelativeDir = `${NATIVE_ATTACHMENTS_RELATIVE_ROOT}/${runId}`
  const runDirectory = resolveNativeAttachmentPath(workspaceRoot, runRelativeDir)
  await fs.mkdir(runDirectory, { recursive: true })
  assertPhysicalDirectory(runDirectory)

  const materialized: CodevalancheDesktopNativeAttachment[] = []
  for (const { attachment, bytes } of resolved) {
    if (!CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES.includes(
      attachment.mimeType as (typeof CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES)[number],
    )) {
      throw new CodevalancheDesktopNativeAttachmentError(
        `Chat attachment ${attachment.id} has an unsupported type (${attachment.mimeType}).`,
        "invalid_attachment",
      )
    }
    if (bytes.byteLength !== attachment.sizeBytes) {
      throw new CodevalancheDesktopNativeAttachmentError(
        `Chat attachment ${attachment.id} bytes do not match its recorded size.`,
        "attachment_size_mismatch",
      )
    }
    const fileName = buildNativeAttachmentFileName(attachment.id, attachment.fileName, attachment.mimeType)
    // Resolve again after directory creation so the final path is validated
    // against the now-existing ancestors (no traversal, no link components).
    const absolutePath = resolveNativeAttachmentPath(workspaceRoot, `${runRelativeDir}/${fileName}`)
    const relativeToRoot = path.relative(workspaceRoot, absolutePath)
    const isInsideWorkspace = relativeToRoot !== ".." &&
      !relativeToRoot.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeToRoot)

    const existing = await fs.readFile(/*turbopackIgnore: true*/ absolutePath).catch(() => null)
    if (!existing || !existing.equals(bytes)) {
      await writeVerifiedNativeAttachmentFile(absolutePath, bytes)
    }
    const written = await fs.readFile(/*turbopackIgnore: true*/ absolutePath)
    if (sha256(written) !== sha256(bytes)) {
      throw new CodevalancheDesktopNativeAttachmentError(
        `Chat attachment ${attachment.id} failed byte verification after materialization.`,
        "attachment_byte_verification_failed",
      )
    }

    materialized.push({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      kind: attachment.kind,
      absolutePath,
      // This compatibility field is consumed as an @-reference by both
      // native providers. Adopted workspaces use an absolute reference to the
      // verified registry-sidecar file; Codevalanche-managed roots stay relative.
      workspaceRelativePath: (isInsideWorkspace ? relativeToRoot : absolutePath).replace(/\\/g, "/"),
    })
  }
  return materialized
}

/** The ordinary resolver still grants access; accepted metadata only narrows it. */
function assertCodevalancheNativeAcceptedAttachmentConstraints(
  resolved: readonly { attachment: { id: string; batchId: string; fileName: string; mimeType: string; kind: "image" | "document"; sizeBytes: number }; bytes: Uint8Array }[],
  expected: readonly AcceptedAttachmentReference[],
): void {
  if (!matchesCodevalancheAcceptedAttachmentMaterial(resolved, expected)) {
    throw new CodevalancheDesktopNativeAttachmentError("Accepted attachment material changed.", "attachment_byte_verification_failed")
  }
}

async function writeVerifiedNativeAttachmentFile(
  absolutePath: string,
  bytes: Uint8Array,
): Promise<void> {
  const temporaryPath = `${absolutePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    // Re-check containment immediately before the temp write and again before
    // the rename: the target path was resolved before byte verification, and
    // the verification awaits are a check-then-use window.
    const containedTemporaryPath = await prepareContainedWriteUnderRoot({
      containmentRoot: path.dirname(absolutePath),
      filePath: temporaryPath,
      refusalLabel: "Native attachment temp file",
      createParentDirectory: false,
    })
    await createExclusiveFile(containedTemporaryPath, bytes, { mode: 0o600 })

    const stats = await fs.lstat(temporaryPath)
    if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
      throw new CodevalancheDesktopNativeAttachmentError(
        "Native attachment temporary file must be a single physical file.",
        "attachment_target_escape",
      )
    }
    const containedAbsolutePath = await prepareContainedWriteUnderRoot({
      containmentRoot: path.dirname(absolutePath),
      filePath: absolutePath,
      refusalLabel: "Native attachment file",
      createParentDirectory: false,
    })
    await moveEntry(containedTemporaryPath, containedAbsolutePath)
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Bounded cleanup of run-bound native attachment directories. Recent runs are
 * kept because resumed native sessions may still reference their files; only
 * directories older than the TTL — and never the runs in keepRunIds — are
 * removed. Hostile link entries under the native root are removed without
 * following them.
 */
export async function collectExpiredCodevalancheDesktopNativeAttachmentRuns(input: {
  workspaceRoot: string
  keepRunIds?: readonly string[]
  now?: Date
  ttlMs?: number
}): Promise<{ deletedRunIds: string[] }> {
  const workspaceRoot = path.resolve(input.workspaceRoot)
  const keep = new Set(input.keepRunIds || [])
  const nowMs = (input.now ?? new Date()).getTime()
  const ttlMs = input.ttlMs ?? NATIVE_ATTACHMENT_RUN_TTL_MS
  let nativeRoot: string
  try {
    nativeRoot = resolveNativeAttachmentPath(workspaceRoot, NATIVE_ATTACHMENTS_RELATIVE_ROOT)
  } catch {
    return { deletedRunIds: [] }
  }
  const entries = await fs.readdir(/*turbopackIgnore: true*/ nativeRoot, { withFileTypes: true }).catch(() => [])
  const deletedRunIds: string[] = []
  for (const entry of entries) {
    if (keep.has(entry.name)) continue
    const entryPath = path.join(/*turbopackIgnore: true*/ nativeRoot, entry.name)
    if (entry.isSymbolicLink()) {
      await fs.rm(entryPath, { recursive: true, force: true })
      deletedRunIds.push(entry.name)
      continue
    }
    const stats = await fs.lstat(entryPath).catch(() => null)
    if (!stats) continue
    if (nowMs - stats.mtimeMs <= ttlMs) continue
    await fs.rm(entryPath, { recursive: true, force: true })
    deletedRunIds.push(entry.name)
  }
  return { deletedRunIds }
}

/**
 * Bounded usage record for the Activity timeline: count, total bytes, and
 * per-file name/type/size/kind. Never content, base64, or filesystem paths.
 */
function buildCodevalancheDesktopNativeAttachmentsDeliveredEvidence(
  attachments: readonly CodevalancheDesktopNativeAttachment[],
  format: CodevalancheNativeAttachmentsOutcomeFormat = CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT,
): string {
  return JSON.stringify({
    format,
    count: attachments.length,
    totalBytes: attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0),
    files: attachments.map((attachment) => ({
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      kind: attachment.kind,
    })),
  })
}

/**
 * The record a COMPLETED native turn leaves for its attachments: delivered when
 * the harness echoed every file back, unconfirmed when it did not. Never a
 * failure of a completed turn (see `codevalancheNativeAttachmentOutcome.ts`).
 */
export function buildCodevalancheDesktopNativeAttachmentsOutcomeEvidence(
  attachments: readonly CodevalancheDesktopNativeAttachment[],
  acknowledged: boolean,
): string {
  return buildCodevalancheDesktopNativeAttachmentsDeliveredEvidence(
    attachments,
    acknowledged ? CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT : CODEVALANCHE_NATIVE_ATTACHMENTS_UNCONFIRMED_FORMAT,
  )
}

function resolveNativeAttachmentPath(workspaceRoot: string, relativePath: string): string {
  try {
    return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, relativePath)
  } catch (error) {
    throw new CodevalancheDesktopNativeAttachmentError(
      error instanceof Error ? error.message : "Native attachment path is invalid.",
      "attachment_target_escape",
    )
  }
}

function assertPhysicalDirectory(directoryPath: string): void {
  const stats = lstatSync(directoryPath)
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new CodevalancheDesktopNativeAttachmentError(
      "Native attachment run directory must be a physical directory.",
      "attachment_target_escape",
    )
  }
}

function buildNativeAttachmentFileName(id: string, storedFileName: string, mimeType: string): string {
  const acceptedExtensions = CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS[mimeType]
  if (!acceptedExtensions || acceptedExtensions.length === 0) {
    throw new CodevalancheDesktopNativeAttachmentError(
      `Chat attachment ${id} has no deliverable extension for ${mimeType}.`,
      "invalid_attachment",
    )
  }
  const baseName = path.basename(storedFileName.trim().replace(/\\/g, "/"))
  const extensionMatch = /\.([^.]+)$/.exec(baseName)
  const extension = extensionMatch?.[1]?.toLowerCase() || ""
  if (extension && !acceptedExtensions.includes(extension)) {
    throw new CodevalancheDesktopNativeAttachmentError(
      `Chat attachment ${id} extension .${extension} conflicts with its verified type ${mimeType}.`,
      "attachment_mime_extension_mismatch",
    )
  }
  const stem = (extension ? baseName.slice(0, -(extension.length + 1)) : baseName)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 120)
  const finalExtension = extension || acceptedExtensions[0]
  return `${id}-${stem || "attachment"}.${finalExtension}`
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}
