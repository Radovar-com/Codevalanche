import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES, CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS, CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_SIGNATURES, resolveCodevalancheWorkspaceChatAttachmentKind } from "./workspaceChatAttachmentMimeContract.ts"
export { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES, CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS } from "./workspaceChatAttachmentMimeContract.ts"

import type { CodevalancheWorkspaceChatAttachmentWorkspaceResolver } from "./workspaceChatAttachmentWorkspaceResolver.ts"
export type { CodevalancheWorkspaceChatAttachmentWorkspaceResolver } from "./workspaceChatAttachmentWorkspaceResolver.ts"

import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "./schemas/shared.ts"
import { randomUUID } from "node:crypto"
import type { AcceptedAttachmentReference } from "../../agent/codevalancheAcceptedAttachmentSnapshot.ts"
import { matchesCodevalancheAcceptedAttachmentMaterial } from "../../agent/codevalancheAcceptedAttachmentIntegrity.ts"
import fs from "node:fs/promises"
import { writeFileAtomicDurable } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import { z, type ZodType } from "zod"

import type { TextModelInputPart } from "../../ai/textModels.ts"
import { SessionAuthzError } from "../session/sessionErrors.ts"
import {
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_TEXT_BYTES,
  CodevalancheWorkspaceDocxAttachmentError,
  extractCodevalancheWorkspaceDocxText,
  isDocxMimeType,
} from "./workspaceChatAttachmentDocx.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { selectChatAttachmentsNoQueuedWorkReferences } from "./workspacePromptQueueAttachmentReferences.ts"
import { removeEmptyCodevalancheChatAttachmentBatchDirectories } from "./workspaceChatAttachmentEmptyBatches.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"
import { CodevalancheWorkspaceAuthError, type CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"

const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_VERSION = 1
const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_ROOT = ".creator/chat-attachments"
const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_INDEX = `${CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_ROOT}/index.json`
const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_UNCONSUMED_TTL_MS = 24 * 60 * 60 * 1000

export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT }
export {
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_EXPANDED_XML_BYTES,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_TEXT_BYTES,
} from "./workspaceChatAttachmentDocx.ts"
export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_PART_MAX_BASE64_CHARS =
  Math.ceil(CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_BYTES / 3) * 4
export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_REQUEST_MAX_BASE64_CHARS =
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT *
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_PART_MAX_BASE64_CHARS
// The count cap is per active prompt batch; the persisted index keeps historical consumed attachments.
const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_INDEX_MAX_ENTRIES = Number.MAX_SAFE_INTEGER

export const CodevalancheWorkspaceChatAttachmentUploadRequestSchema = z.object({
  batchId: z.string().min(1).max(96),
  fileName: z.string().min(1).max(1_024),
  mimeType: z.string().min(1).max(160),
  contentBase64: z.string().min(1),
  /**
   * IDs explicitly removed from the current batch by the composer. Uploads
   * still in flight have no ID yet, so all other unconsumed rows count.
   */
  removedAttachmentIds: z.array(z.string().min(1).max(96)).max(64).optional(),
})

export type CodevalancheWorkspaceChatAttachmentUploadRequest = z.infer<
  typeof CodevalancheWorkspaceChatAttachmentUploadRequestSchema
>

export const CodevalancheWorkspaceChatAttachmentSchema = z.object({
  id: z.string().min(1),
  batchId: z.string().min(1),
  runId: z.string().min(1).nullable().prefault(null),
  fileName: z.string().min(1).max(240),
  mimeType: z.string().min(1).max(160),
  sizeBytes: z.number().int().nonnegative(),
  assetRelativePath: z.string().min(1),
  kind: z.enum(["image", "document"]),
  createdAt: z.string().datetime(),
  consumedAt: z.string().datetime().nullable().prefault(null),
  /** Retention only: this marker grants no read, dispatch or receipt authority. */
  acceptedSnapshotHold: z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), runId: z.string().min(1) }).optional(),
})

export type CodevalancheWorkspaceChatAttachment = z.infer<
  typeof CodevalancheWorkspaceChatAttachmentSchema
>

export type CodevalancheWorkspaceChatAttachmentSummary = Pick<
  CodevalancheWorkspaceChatAttachment,
  "id" | "batchId" | "fileName" | "mimeType" | "sizeBytes" | "kind"
>

const CodevalancheWorkspaceChatAttachmentsIndexSchema = z.object({
  version: z.literal(CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_VERSION),
  workspaceId: z.string().min(1),
  attachments: z.array(CodevalancheWorkspaceChatAttachmentSchema),
  updatedAt: z.string().datetime(),
})

type CodevalancheWorkspaceChatAttachmentsIndex = z.infer<
  typeof CodevalancheWorkspaceChatAttachmentsIndexSchema
>

const chatAttachmentsLedger = createBoundedJsonLedger<
  CodevalancheWorkspaceChatAttachment,
  CodevalancheWorkspaceChatAttachmentsIndex
>({
  relativePath: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_INDEX,
  entrySchema: CodevalancheWorkspaceChatAttachmentSchema as ZodType<CodevalancheWorkspaceChatAttachment>,
  max: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_INDEX_MAX_ENTRIES,
  dedupKey: (attachment) => attachment.id,
  document: {
    schema: CodevalancheWorkspaceChatAttachmentsIndexSchema as ZodType<CodevalancheWorkspaceChatAttachmentsIndex>,
    getEntries: (document) => document.attachments,
    build: ({ workspaceId, entries, previousDocument, now }) => ({
      version: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_VERSION,
      workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown",
      attachments: entries,
      updatedAt: now,
    }),
  },
})

/**
 * The one classification of attachment failures. Routes, the studio client and
 * the tests all read this union; none of them keeps a second list.
 * `attachment_mime_extension_mismatch` is reserved for a stored name whose
 * extension contradicts the declared type. Contents that do not carry the
 * declared type's signature stay `invalid_attachment`.
 */
export type CodevalancheWorkspaceChatAttachmentErrorCode =
  | "invalid_attachment"
  | "attachment_mime_extension_mismatch"
  | "attachment_not_found"
  | "attachment_already_consumed"
  | "parse_error"

export class CodevalancheWorkspaceChatAttachmentError extends Error {
  readonly code: CodevalancheWorkspaceChatAttachmentErrorCode

  constructor(message: string, code: CodevalancheWorkspaceChatAttachmentErrorCode) {
    super(message)
    this.name = "CodevalancheWorkspaceChatAttachmentError"
    this.code = code
  }
}

export async function createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver(input: {
  resolveWorkspace: CodevalancheWorkspaceChatAttachmentWorkspaceResolver
  workspaceId: string
  batchId: string
  fileName: string
  mimeType: string
  contentBase64: string
  /** Audit F3: see `CodevalancheWorkspaceChatAttachmentUploadRequestSchema`. */
  removedAttachmentIds?: readonly string[]
  tenantContext?: CodevalancheWorkspaceTenantContext
  /** Set only by project start, while the workspace is still unpublished. */
  allowUnpublishedWorkspace?: boolean
}): Promise<CodevalancheWorkspaceChatAttachmentSummary> {
  const workspace = await input.resolveWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    allowUnpublished: input.allowUnpublishedWorkspace,
  })
  const batchId = normalizeBatchId(input.batchId)
  const fileName = normalizeFileName(input.fileName)
  const mimeType = normalizeMimeType(input.mimeType)
  const contentBase64 = normalizeBase64Payload(input.contentBase64)
  const content = Buffer.from(contentBase64, "base64")
  const sizeBytes = content.byteLength
  if (sizeBytes === 0) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment content cannot be empty.",
      "invalid_attachment",
    )
  }
  if (sizeBytes > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_BYTES) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment is too large. Keep files under 10 MB.",
      "invalid_attachment",
    )
  }
  // Runs before the asset is written and before the index records it, so a
  // file that fails here never becomes a row anything downstream can trust.
  assertCodevalancheWorkspaceChatAttachmentIntegrity({ fileName, mimeType, content })

  return withAttachmentIndexLock(workspace.rootDir, async () => {
    await collectExpiredCodevalancheWorkspaceChatAttachmentsForWorkspace({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })

    const index = await readAttachmentsIndex({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })
    // Count every unconsumed row, including uploads the client has not yet
    // received an ID for. Only explicit removals release a slot.
    const removed = new Set(input.removedAttachmentIds ?? [])
    const activeBatchCount = index.attachments.filter((attachment) =>
      attachment.batchId === batchId && attachment.consumedAt === null && !removed.has(attachment.id)
    ).length
    if (activeBatchCount >= CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT) {
      throw new CodevalancheWorkspaceChatAttachmentError(
        `A chat prompt can include at most ${CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT} attachments.`,
        "invalid_attachment",
      )
    }

    const now = new Date().toISOString()
    const id = `cwaa_${randomUUID()}`
    const attachment: CodevalancheWorkspaceChatAttachment = {
      id,
      batchId,
      runId: null,
      fileName,
      mimeType,
      sizeBytes,
      assetRelativePath: buildAttachmentAssetRelativePath(batchId, id, fileName),
      kind: resolveCodevalancheWorkspaceChatAttachmentKind(mimeType),
      createdAt: now,
      consumedAt: null,
    }
    await writeAttachmentAsset({
      workspaceRoot: workspace.rootDir,
      relativePath: attachment.assetRelativePath,
      contentBase64,
    })
    await writeAttachmentsIndex({
      workspaceRoot: workspace.rootDir,
      index: {
        version: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_VERSION,
        workspaceId: workspace.id,
        attachments: [...index.attachments, attachment],
        updatedAt: now,
      },
    })

    return toAttachmentSummary(attachment)
  })
}

/**
 * Whether a batch already holds unconsumed attachments. Project start uses it
 * so resuming an interrupted start stores its screenshot once, no matter how
 * many times the start is retried.
 */
export async function countUnconsumedCodevalancheWorkspaceChatAttachmentsInBatchWithWorkspaceResolver(input: {
  resolveWorkspace: CodevalancheWorkspaceChatAttachmentWorkspaceResolver
  workspaceId: string
  batchId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  allowUnpublishedWorkspace?: boolean
}): Promise<number> {
  const workspace = await input.resolveWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    allowUnpublished: input.allowUnpublishedWorkspace,
  })
  const batchId = normalizeBatchId(input.batchId)
  const index = await readAttachmentsIndex({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
  })
  return index.attachments.filter(
    (attachment) => attachment.batchId === batchId && attachment.consumedAt === null,
  ).length
}

export async function resolveCodevalancheWorkspaceChatAttachmentsForRunWithWorkspaceResolver(input: {
  resolveWorkspace: CodevalancheWorkspaceChatAttachmentWorkspaceResolver
  workspaceId: string
  batchId?: string | null
  attachmentIds?: string[]
  runId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<{
  attachments: CodevalancheWorkspaceChatAttachmentSummary[]
  parts: TextModelInputPart[]
}> {
  const attachmentIds = [...new Set(input.attachmentIds || [])]
  if (attachmentIds.length === 0) {
    return { attachments: [], parts: [] }
  }
  if (attachmentIds.length > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      `A chat prompt can include at most ${CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT} attachments.`,
      "invalid_attachment",
    )
  }

  const workspace = await input.resolveWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
  })
  return withAttachmentIndexLock(workspace.rootDir, async () => {
    const normalizedBatchId = input.batchId ? normalizeBatchId(input.batchId) : null
    const index = await readAttachmentsIndex({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })
    const byId = new Map(index.attachments.map((attachment) => [attachment.id, attachment]))
    const attachments = attachmentIds.map((attachmentId) => {
      const attachment = byId.get(attachmentId)
      if (!attachment) {
        throw new CodevalancheWorkspaceChatAttachmentError(
          `Chat attachment ${attachmentId} was not found.`,
          "attachment_not_found",
        )
      }
      if (normalizedBatchId && attachment.batchId !== normalizedBatchId) {
        throw new CodevalancheWorkspaceChatAttachmentError(
          `Chat attachment ${attachmentId} does not belong to this prompt batch.`,
          "attachment_not_found",
        )
      }
      if (
        attachment.runId !== null &&
        attachment.runId !== input.runId &&
        attachment.batchId !== normalizedBatchId
      ) {
        throw new CodevalancheWorkspaceChatAttachmentError(
          `Chat attachment ${attachmentId} was already submitted with another run.`,
          "attachment_already_consumed",
        )
      }
      return attachment
    })

    const parts: TextModelInputPart[] = []
    let requestBase64Chars = 0
    for (const attachment of attachments) {
      const data = await readAttachmentAsset({
        workspaceRoot: workspace.rootDir,
        relativePath: attachment.assetRelativePath,
      })
      assertAttachmentModelPartBase64WithinLimit(data)
      // Before this row becomes a provider part, and before the consumption
      // write below marks it spent.
      assertCodevalancheWorkspaceChatAttachmentIntegrity({
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        content: Buffer.from(data, "base64"),
      })

      let part: TextModelInputPart
      if (attachment.kind === "image") {
        part = {
          type: "image",
          mimeType: attachment.mimeType,
          data,
          detail: "auto",
          fileName: attachment.fileName,
        }
      } else if (isDocxMimeType(attachment.mimeType)) {
        const text = extractDocxTextFromBase64(data)
        const textBytes = Buffer.byteLength(text, "utf8")
        if (textBytes > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_TEXT_BYTES) {
          throw docxExpansionLimitError()
        }
        const encodedLength = Math.ceil(textBytes / 3) * 4
        if (encodedLength > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_PART_MAX_BASE64_CHARS) {
          throw docxExpansionLimitError()
        }
        part = {
          type: "document",
          mimeType: "text/plain",
          data: Buffer.from(text, "utf8").toString("base64"),
          fileName: attachment.fileName,
        }
      } else {
        part = {
          type: "document",
          mimeType: attachment.mimeType,
          data,
          fileName: attachment.fileName,
        }
      }

      requestBase64Chars += part.data.length
      if (requestBase64Chars > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_REQUEST_MAX_BASE64_CHARS) {
        throw new CodevalancheWorkspaceChatAttachmentError(
          "Attachment batch exceeds the model request payload safety limit.",
          "invalid_attachment",
        )
      }
      parts.push(part)
    }
    const now = new Date().toISOString()
    const attachmentIdSet = new Set(attachmentIds)
    await writeAttachmentsIndex({
      workspaceRoot: workspace.rootDir,
      index: {
        ...index,
        attachments: index.attachments.map((attachment) =>
          attachmentIdSet.has(attachment.id)
            ? {
              ...attachment,
              runId: input.runId,
              consumedAt: attachment.consumedAt ?? now,
            }
            : attachment,
        ),
        updatedAt: now,
      },
    })

    return {
      attachments: attachments.map(toAttachmentSummary),
      parts,
    }
  })
}

/**
 * Root-based resolution for native external runs. Desktop external runs carry
 * a trusted workspace ROOT (bound and validated by the run policy) rather than
 * a registry workspace id, so this reads the same ledger index at that root,
 * applies the exact consumption rules of
 * {@link resolveCodevalancheWorkspaceChatAttachmentsForRun}, marks the attachments
 * consumed by the run, and returns the verified raw bytes in input order.
 * DOCX and every other document type stay byte-identical: native providers
 * receive real files, never extracted or re-encoded content.
 */
export async function resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun(input: {
  workspaceRoot: string
  batchId?: string | null
  attachmentIds?: string[]
  runId: string
  /** Accepted-snapshot dispatch defers consumption to its verified receipt. */
  consume?: boolean
  expectedAttachments?: readonly AcceptedAttachmentReference[]
  retainForAcceptedSnapshot?: string
}): Promise<Array<{ attachment: CodevalancheWorkspaceChatAttachment; bytes: Buffer }>> {
  const consume = input.consume !== false
  const expected = input.expectedAttachments?.map(reference => ({ ...reference }))
  const requestedBatchId = input.batchId
  const retainDigest = input.retainForAcceptedSnapshot
  if (retainDigest !== undefined && (!expected || !/^[a-f0-9]{64}$/.test(retainDigest))) {
    throw new CodevalancheWorkspaceChatAttachmentError("Accepted snapshot retention requires exact material constraints.", "invalid_attachment")
  }
  const attachmentIds = [...new Set(input.attachmentIds || [])]
  if (attachmentIds.length === 0) {
    if (expected?.length) throw new CodevalancheWorkspaceChatAttachmentError("Accepted attachments are missing.", "invalid_attachment")
    return []
  }
  if (attachmentIds.length > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      `A chat prompt can include at most ${CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT} attachments.`,
      "invalid_attachment",
    )
  }
  const runId = input.runId.trim()
  if (!runId) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Native attachment resolution requires a run id.",
      "invalid_attachment",
    )
  }
  const workspaceRoot = path.resolve(input.workspaceRoot)

  return withAttachmentIndexLock(workspaceRoot, async () => {
    const normalizedBatchId = requestedBatchId ? normalizeBatchId(requestedBatchId) : null
    let index: CodevalancheWorkspaceChatAttachmentsIndex
    try {
      index = await chatAttachmentsLedger.readDocument({
        workspaceId: "native-run:unbound",
        workspaceRoot,
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new CodevalancheWorkspaceChatAttachmentError(
          `Chat attachment ${attachmentIds[0]} was not found.`,
          "attachment_not_found",
        )
      }
      if (error instanceof CodevalancheWorkspaceChatAttachmentError) throw error
      throw new CodevalancheWorkspaceChatAttachmentError(
        "Chat attachment index could not be parsed.",
        "parse_error",
      )
    }

    const attachments = selectCodevalancheWorkspaceChatAttachmentsForNativeRun({
      index,
      attachmentIds,
      normalizedBatchId,
      runId,
    })

    const resolved: Array<{ attachment: CodevalancheWorkspaceChatAttachment; bytes: Buffer }> = []
    for (const attachment of attachments) {
      const data = await readAttachmentAsset({
        workspaceRoot,
        relativePath: attachment.assetRelativePath,
      })
      assertAttachmentModelPartBase64WithinLimit(data)
      const bytes = Buffer.from(data, "base64")
      // Before the native file is materialized on disk, before the runner sees
      // it, and before the consumption write below.
      assertCodevalancheWorkspaceChatAttachmentIntegrity({
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        content: bytes,
      })
      resolved.push({ attachment, bytes })
    }

    if (expected && !matchesCodevalancheAcceptedAttachmentMaterial(resolved, expected)) {
      throw new CodevalancheWorkspaceChatAttachmentError("Accepted attachment material changed.", "invalid_attachment")
    }
    if (!consume) {
      if (retainDigest) {
        const ids = new Set(attachmentIds)
        await writeAttachmentsIndex({ workspaceRoot, index: { ...index,
          attachments: index.attachments.map(attachment => ids.has(attachment.id) && !attachment.acceptedSnapshotHold
            ? { ...attachment, acceptedSnapshotHold: { digest: retainDigest, runId } } : attachment),
          updatedAt: new Date().toISOString(),
        } })
      }
      return resolved
    }

    const now = new Date().toISOString()
    const attachmentIdSet = new Set(attachmentIds)
    await writeAttachmentsIndex({
      workspaceRoot,
      index: {
        ...index,
        attachments: index.attachments.map((attachment) =>
          attachmentIdSet.has(attachment.id)
            ? {
              ...attachment,
              runId,
              consumedAt: attachment.consumedAt ?? now,
              acceptedSnapshotHold: undefined,
            }
            : attachment,
        ),
        updatedAt: now,
      },
    })

    return resolved
  })
}

export async function readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun(input: {
  workspaceRoot: string
  batchId?: string | null
  attachmentIds?: string[]
  runId: string
}): Promise<CodevalancheWorkspaceChatAttachmentSummary[]> {
  const attachmentIds = [...new Set(input.attachmentIds || [])]
  if (attachmentIds.length === 0) return []
  if (attachmentIds.length > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      `A chat prompt can include at most ${CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT} attachments.`,
      "invalid_attachment",
    )
  }
  const runId = input.runId.trim()
  if (!runId) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Native attachment resolution requires a run id.",
      "invalid_attachment",
    )
  }
  const workspaceRoot = path.resolve(input.workspaceRoot)

  return withAttachmentIndexLock(workspaceRoot, async () => {
    const normalizedBatchId = input.batchId ? normalizeBatchId(input.batchId) : null
    let index: CodevalancheWorkspaceChatAttachmentsIndex
    try {
      index = await chatAttachmentsLedger.readDocument({
        workspaceId: "native-run:unbound",
        workspaceRoot,
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new CodevalancheWorkspaceChatAttachmentError(
          `Chat attachment ${attachmentIds[0]} was not found.`,
          "attachment_not_found",
        )
      }
      if (error instanceof CodevalancheWorkspaceChatAttachmentError) throw error
      throw new CodevalancheWorkspaceChatAttachmentError(
        "Chat attachment index could not be parsed.",
        "parse_error",
      )
    }

    return selectCodevalancheWorkspaceChatAttachmentsForNativeRun({
      index,
      attachmentIds,
      normalizedBatchId,
      runId,
    }).map(toAttachmentSummary)
  })
}

function selectCodevalancheWorkspaceChatAttachmentsForNativeRun(input: {
  index: CodevalancheWorkspaceChatAttachmentsIndex
  attachmentIds: string[]
  normalizedBatchId: string | null
  runId: string
}) {
  const byId = new Map(input.index.attachments.map((attachment) => [attachment.id, attachment]))
  return input.attachmentIds.map((attachmentId) => {
    const attachment = byId.get(attachmentId)
    if (!attachment) {
      throw new CodevalancheWorkspaceChatAttachmentError(
        `Chat attachment ${attachmentId} was not found.`,
        "attachment_not_found",
      )
    }
    if (input.normalizedBatchId && attachment.batchId !== input.normalizedBatchId) {
      throw new CodevalancheWorkspaceChatAttachmentError(
        `Chat attachment ${attachmentId} does not belong to this prompt batch.`,
        "attachment_not_found",
      )
    }
    if (
      attachment.runId !== null &&
      attachment.runId !== input.runId &&
      attachment.batchId !== input.normalizedBatchId
    ) {
      throw new CodevalancheWorkspaceChatAttachmentError(
        `Chat attachment ${attachmentId} was already submitted with another run.`,
        "attachment_already_consumed",
      )
    }
    return attachment
  })
}

export async function readCodevalancheWorkspaceChatAttachmentAssetWithWorkspaceResolver(input: {
  resolveWorkspace: CodevalancheWorkspaceChatAttachmentWorkspaceResolver
  workspaceId: string
  attachmentId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<{
  attachment: CodevalancheWorkspaceChatAttachmentSummary
  bytes: Uint8Array
}> {
  const workspace = await input.resolveWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
  }).catch((error: unknown) => {
    if ((error instanceof SessionAuthzError || error instanceof CodevalancheWorkspaceAuthError) && error.status === 404) {
      throw new CodevalancheWorkspaceChatAttachmentError("Chat attachment was not found.", "attachment_not_found")
    }
    throw error
  })
  return withAttachmentIndexLock(workspace.rootDir, async () => {
    const index = await readAttachmentsIndex({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })
    const attachment = index.attachments.find((candidate) => candidate.id === input.attachmentId)
    if (!attachment) {
      throw new CodevalancheWorkspaceChatAttachmentError(
        `Chat attachment ${input.attachmentId} was not found.`,
        "attachment_not_found",
      )
    }

    const data = await readAttachmentAsset({
      workspaceRoot: workspace.rootDir,
      relativePath: attachment.assetRelativePath,
    })
    const bytes = Buffer.from(data, "base64")
    // The response serves these bytes under the row's declared Content-Type,
    // so they are checked before they leave the boundary rather than after a
    // browser has already been told what they are.
    assertCodevalancheWorkspaceChatAttachmentIntegrity({
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      content: bytes,
    })
    return {
      attachment: toAttachmentSummary(attachment),
      bytes,
    }
  })
}

export async function collectExpiredCodevalancheWorkspaceChatAttachmentsWithWorkspaceResolver(input: {
  resolveWorkspace: CodevalancheWorkspaceChatAttachmentWorkspaceResolver
  workspaceId: string
  now?: Date
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<{ deletedCount: number }> {
  const workspace = await input.resolveWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
  })
  return withAttachmentIndexLock(workspace.rootDir, () =>
    collectExpiredCodevalancheWorkspaceChatAttachmentsForWorkspace({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      now: input.now,
    }),
  )
}

async function collectExpiredCodevalancheWorkspaceChatAttachmentsForWorkspace(input: {
  workspaceId: string
  workspaceRoot: string
  now?: Date
}): Promise<{ deletedCount: number }> {
  const index = await readAttachmentsIndex({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
  })
  const now = input.now ?? new Date()
  const cutoffMs = now.getTime() - CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_UNCONSUMED_TTL_MS
  const candidates = index.attachments.filter((attachment) =>
    attachment.consumedAt === null &&
    !attachment.acceptedSnapshotHold &&
    Date.parse(attachment.createdAt) < cutoffMs
  )
  // #78: the 24 h rule is for files nobody is waiting on. A prompt waiting in a
  // queue (or reserved by a Steer, or still in the draft queue) names its files
  // by id and consumes them only when it runs. One read of the queue ledgers
  // spares those; unreadable ledgers spare every candidate.
  const expired = await selectChatAttachmentsNoQueuedWorkReferences({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    candidates,
  })
  if (expired.length === 0) {
    await removeEmptyAttachmentBatchDirectories(input.workspaceRoot, now)
    return { deletedCount: 0 }
  }

  await Promise.all(expired.map((attachment) =>
    deleteAttachmentAsset({
      workspaceRoot: input.workspaceRoot,
      relativePath: attachment.assetRelativePath,
    }),
  ))
  const expiredIds = new Set(expired.map((attachment) => attachment.id))
  await writeAttachmentsIndex({
    workspaceRoot: input.workspaceRoot,
    index: {
      ...index,
      attachments: index.attachments.filter((attachment) => !expiredIds.has(attachment.id)),
      updatedAt: now.toISOString(),
    },
  })
  await removeEmptyAttachmentBatchDirectories(input.workspaceRoot, now)
  return { deletedCount: expired.length }
}

/** #79: the empty `cab_*` folders expiry leaves behind. Never fails the pass. */
async function removeEmptyAttachmentBatchDirectories(workspaceRoot: string, now: Date) {
  await removeEmptyCodevalancheChatAttachmentBatchDirectories({
    attachmentsRoot: resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_ROOT),
    nowMs: now.getTime(),
  }).catch(() => 0)
}

// Every attachment change reads the whole index and writes it back whole. The
// wait chain is process-wide, not per module copy: Next gives routes and the
// instrumentation layer (the expiry sweep) their own copy of this module, and
// two copies each holding their own lock would drop each other's new rows.
async function withAttachmentIndexLock<T>(
  workspaceRoot: string,
  task: () => Promise<T>,
): Promise<T> {
  return withCodevalancheWorkspaceMutationLock(`chat-attachments-index:${path.resolve(workspaceRoot)}`, task)
}

function toAttachmentSummary(
  attachment: CodevalancheWorkspaceChatAttachment,
): CodevalancheWorkspaceChatAttachmentSummary {
  return {
    id: attachment.id,
    batchId: attachment.batchId,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    kind: attachment.kind,
  }
}

async function readAttachmentsIndex(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<CodevalancheWorkspaceChatAttachmentsIndex> {
  try {
    const parsed = await chatAttachmentsLedger.readDocument(input)
    if (parsed.workspaceId !== input.workspaceId) {
      throw new CodevalancheWorkspaceChatAttachmentError(
        "Chat attachment index workspace mismatch.",
        "parse_error",
      )
    }
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        version: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_VERSION,
        workspaceId: input.workspaceId,
        attachments: [],
        updatedAt: new Date().toISOString(),
      }
    }
    if (error instanceof CodevalancheWorkspaceChatAttachmentError) {
      throw error
    }
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Chat attachment index could not be parsed.",
      "parse_error",
    )
  }
}

async function writeAttachmentsIndex(input: {
  workspaceRoot: string
  index: CodevalancheWorkspaceChatAttachmentsIndex
}) {
  await chatAttachmentsLedger.replaceAll({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.index.workspaceId,
    entries: input.index.attachments,
  })
}

async function writeAttachmentAsset(input: {
  workspaceRoot: string
  relativePath: string
  contentBase64: string
}) {
  let absolutePath = resolveCodevalancheWorkspaceInternalMetadataPath(input.workspaceRoot, input.relativePath)
  await fs.mkdir(/*turbopackIgnore: true*/ path.dirname(absolutePath), { recursive: true })
  absolutePath = resolveCodevalancheWorkspaceInternalMetadataPath(input.workspaceRoot, input.relativePath)
  await writeFileAtomicDurable(/*turbopackIgnore: true*/ absolutePath, `${input.contentBase64}\n`)
}

async function readAttachmentAsset(input: {
  workspaceRoot: string
  relativePath: string
}) {
  const absolutePath = resolveCodevalancheWorkspaceInternalMetadataPath(input.workspaceRoot, input.relativePath)
  try {
    const stats = await fs.stat(/*turbopackIgnore: true*/ absolutePath)
    if (stats.size > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_PART_MAX_BASE64_CHARS + 2) {
      throw new CodevalancheWorkspaceChatAttachmentError(
        "Attachment asset exceeds the model request payload safety limit.",
        "invalid_attachment",
      )
    }
    return normalizeBase64Payload(await fs.readFile(/*turbopackIgnore: true*/ absolutePath, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new CodevalancheWorkspaceChatAttachmentError(
        "Chat attachment asset is missing.",
        "attachment_not_found",
      )
    }
    throw error
  }
}

async function deleteAttachmentAsset(input: {
  workspaceRoot: string
  relativePath: string
}) {
  await fs.rm(/*turbopackIgnore: true*/ resolveCodevalancheWorkspaceInternalMetadataPath(input.workspaceRoot, input.relativePath), { force: true })
}

function normalizeBatchId(value: string) {
  const trimmed = value.trim()
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(trimmed)) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment batch id is invalid.",
      "invalid_attachment",
    )
  }
  return trimmed
}

function normalizeFileName(value: string) {
  const basename = path.basename(value.trim().replace(/\\/g, "/"))
  if (!basename || basename === "." || basename === "..") {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment file name is required.",
      "invalid_attachment",
    )
  }
  return basename.slice(0, 240)
}

function normalizeMimeType(value: string) {
  // Browsers and desktop pickers send "image/png; charset=binary" and vary the
  // case freely. Only the type/subtype decides what the file is; parameters
  // never widen the allowlist and never name a second type.
  const mimeType = (value.split(";", 1)[0] || "").trim().toLowerCase()
  if (!CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES.includes(
    mimeType as (typeof CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES)[number],
  )) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Studio chat attachments support PNG, JPEG, WebP, SVG, PDF, DOCX, TXT, JSON, and Markdown files.",
      "invalid_attachment",
    )
  }
  return mimeType
}

function assertAttachmentNameMatchesMimeType(fileName: string, mimeType: string) {
  const acceptedExtensions = CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS[mimeType]
  if (!acceptedExtensions || acceptedExtensions.length === 0) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      `Attachment "${fileName}": type ${mimeType} has no accepted file extension.`,
      "invalid_attachment",
    )
  }
  // Only the trailing extension matters: it is the one every downstream reader
  // and every operating system uses, so "screenshot.png.pdf" is a PDF name.
  const extension = /\.([^.]+)$/.exec(fileName)?.[1]?.toLowerCase() || ""
  if (!extension) {
    // A pasted or drag-dropped file can legitimately arrive unnamed; the
    // canonical extension is applied on delivery.
    return
  }
  if (!acceptedExtensions.includes(extension)) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      `Attachment "${fileName}": extension .${extension} does not match the declared type `
      + `${mimeType}. Expected ${acceptedExtensions.map((accepted) => `.${accepted}`).join(", ")}.`,
      "attachment_mime_extension_mismatch",
    )
  }
}

function assertAttachmentContentMatchesMimeType(
  content: Uint8Array,
  mimeType: string,
  fileName: string,
) {
  const signatures = CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_SIGNATURES[mimeType]
  if (!signatures) {
    // Text formats carry no signature. Guessing at their contents would be the
    // generic sniffing this boundary deliberately does not do.
    return
  }
  const matches = signatures.some((segments) =>
    segments.every((segment) =>
      // A file too short to carry the whole segment fails here rather than
      // passing on the prefix it happens to have.
      segment.bytes.every((byte, offset) => content[segment.offset + offset] === byte),
    ),
  )
  if (!matches) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      `Attachment "${fileName}": contents are not a valid ${mimeType} file. `
      + "Upload the original file rather than a renamed copy.",
      "invalid_attachment",
    )
  }
}

/**
 * The single integrity authority for a chat attachment: the stored name, the
 * declared type and the bytes have to describe one file.
 *
 * Every boundary that lets attachment bytes out calls this -- the upload, the
 * model-loop resolver, the native-run resolver and the asset read behind
 * preview/download -- because a row already in the index is not evidence about
 * the bytes next to it. It runs before consumption is recorded, before a
 * provider is invoked, before a native file is materialized and before a
 * preview is served.
 */
export function assertCodevalancheWorkspaceChatAttachmentIntegrity(input: {
  fileName: string
  mimeType: string
  content: Uint8Array
}): void {
  assertAttachmentNameMatchesMimeType(input.fileName, input.mimeType)
  assertAttachmentContentMatchesMimeType(input.content, input.mimeType, input.fileName)
}

function extractDocxTextFromBase64(contentBase64: string) {
  try {
    return extractCodevalancheWorkspaceDocxText(normalizeBase64Payload(contentBase64))
  } catch (error) {
    if (
      error instanceof CodevalancheWorkspaceDocxAttachmentError &&
      error.kind === "expansion_limit"
    ) {
      throw docxExpansionLimitError()
    }
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Invalid attachment: DOCX content could not be read. Please upload a DOCX, PDF, or Markdown file.",
      "invalid_attachment",
    )
  }
}

function normalizeBase64Payload(value: string) {
  const withoutDataUrl = value.includes(",") && value.trim().startsWith("data:")
    ? value.trim().slice(value.trim().indexOf(",") + 1)
    : value
  const compact = withoutDataUrl.replace(/\s+/g, "")
  // An empty payload is an empty file, not a malformed one, and saying so is
  // the difference between a user re-exporting and a user re-encoding.
  if (compact.length === 0) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment content cannot be empty.",
      "invalid_attachment",
    )
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment content must be valid base64.",
      "invalid_attachment",
    )
  }
  return Buffer.from(compact, "base64").toString("base64")
}

function assertAttachmentModelPartBase64WithinLimit(value: string) {
  if (value.length > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_PART_MAX_BASE64_CHARS) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment asset exceeds the model request payload safety limit.",
      "invalid_attachment",
    )
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0
  const decodedBytes = (value.length / 4) * 3 - padding
  if (decodedBytes > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_BYTES) {
    throw new CodevalancheWorkspaceChatAttachmentError(
      "Attachment asset exceeds the 10 MB safety limit.",
      "invalid_attachment",
    )
  }
}

function docxExpansionLimitError() {
  return new CodevalancheWorkspaceChatAttachmentError(
    "Invalid attachment: DOCX expanded content exceeds the 10 MB safety limit.",
    "invalid_attachment",
  )
}

function buildAttachmentAssetRelativePath(batchId: string, id: string, fileName: string) {
  const safeName = fileName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || "image"
  return `${CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENTS_ROOT}/${batchId}/${id}-${safeName || "attachment"}.b64`
}
