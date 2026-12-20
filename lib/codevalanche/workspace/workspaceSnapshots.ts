import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"

import type {
  CodevalancheWorkspaceActivityActor,
  CodevalancheWorkspaceActivitySource,
  CodevalancheWorkspaceSnapshotDetail,
  CodevalancheWorkspaceSnapshotFile,
  CodevalancheWorkspaceSnapshotIndex,
  CodevalancheWorkspaceSnapshotRetentionReceipt,
  CodevalancheWorkspaceSnapshotSummary,
  CodevalancheWorkspaceSnapshotWarning,
} from "./workspaceSchemas.ts"
import {
  CodevalancheWorkspaceSnapshotDetailSchema,
  CodevalancheWorkspaceSnapshotIndexSchema,
  CodevalancheWorkspaceSnapshotSummarySchema,
} from "./workspaceSchemas.ts"
import { resolveWorkspaceSessionActorMetadata } from "./workspaceActorMetadata.ts"
import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  ensureCodevalancheWorkspaceInternalMetadataDirectory,
  resolveCodevalancheWorkspaceInternalMetadataPath,
} from "./workspaceInternalMetadataPath.ts"

const SNAPSHOTS_DIRNAME = "snapshots"
const SNAPSHOT_INDEX_FILENAME = "index.json"
const MAX_SNAPSHOTS = 40
const MAX_INVALID_SNAPSHOT_IDS = 20
const MAX_SNAPSHOT_WARNINGS = 50

class WorkspaceSnapshotRecordError extends Error {
  readonly code:
    | "snapshot_record_files_required"
    | "snapshot_record_invalid"
    | "snapshot_index_write_failed"
  readonly orphanedDetailIds: string[]

  constructor(
    code:
      | "snapshot_record_files_required"
      | "snapshot_record_invalid"
      | "snapshot_index_write_failed",
    input: {
      orphanedDetailIds?: string[]
      cause?: unknown
    } = {},
  ) {
    const reason = code === "snapshot_record_files_required"
      ? "a snapshot must capture at least one file"
      : code === "snapshot_record_invalid"
        ? "the snapshot record does not satisfy the workspace snapshot schema"
        : "the snapshot detail was not committed to the authoritative index"
    super(`${code}:${reason}`, input.cause === undefined ? undefined : { cause: input.cause })
    this.name = "WorkspaceSnapshotRecordError"
    this.code = code
    this.orphanedDetailIds = input.orphanedDetailIds ?? []
  }
}

class WorkspaceSnapshotIntegrityError extends Error {
  readonly code:
    | "snapshot_detail_identity_mismatch"
    | "snapshot_detail_integrity_mismatch"
    | "snapshot_detail_integrity_unknown"
  readonly snapshotId: string

  constructor(
    code:
      | "snapshot_detail_identity_mismatch"
      | "snapshot_detail_integrity_mismatch"
      | "snapshot_detail_integrity_unknown",
    snapshotId: string,
  ) {
    const reason = code === "snapshot_detail_integrity_unknown"
      ? "the snapshot predates durable detail integrity metadata"
      : code === "snapshot_detail_identity_mismatch"
        ? "the snapshot detail identity does not match the requested snapshot"
        : "the snapshot detail no longer matches its capture-time integrity metadata"
    super(`${code}:${snapshotId}:${reason}`)
    this.name = "WorkspaceSnapshotIntegrityError"
    this.code = code
    this.snapshotId = snapshotId
  }
}

export async function readWorkspaceSnapshotIndex(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<CodevalancheWorkspaceSnapshotIndex> {
  const indexPath = getWorkspaceSnapshotIndexPath(input.workspaceRoot)

  try {
    const source = await fs.readFile(/*turbopackIgnore: true*/ indexPath, "utf8")
    const rawIndex = JSON.parse(source)
    const parsed = CodevalancheWorkspaceSnapshotIndexSchema.safeParse(rawIndex)
    if (parsed.success) {
      return parsed.data
    }
    return normalizeLegacyWorkspaceSnapshotIndex({
      workspaceId: input.workspaceId,
      value: rawIndex,
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        workspaceId: input.workspaceId,
        snapshots: [],
        retentionReceipt: null,
        warnings: [],
      }
    }
    throw error
  }
}

function normalizeLegacyWorkspaceSnapshotIndex(input: {
  workspaceId: string
  value: unknown
}): CodevalancheWorkspaceSnapshotIndex {
  if (!input.value || typeof input.value !== "object") {
    return {
      workspaceId: input.workspaceId,
      snapshots: [],
      retentionReceipt: null,
      warnings: [],
    }
  }

  const candidate = input.value as Partial<CodevalancheWorkspaceSnapshotIndex>
  const invalidSnapshotIds: string[] = []
  let invalidEntryCount = 0
  const snapshots = Array.isArray(candidate.snapshots)
    ? candidate.snapshots.flatMap((snapshot) => {
      const parsed = CodevalancheWorkspaceSnapshotSummarySchema.safeParse(snapshot)
      if (!parsed.success || parsed.data.workspaceId !== input.workspaceId) {
        invalidEntryCount += 1
        const snapshotId = readInvalidSnapshotId(snapshot)
        if (
          snapshotId &&
          invalidSnapshotIds.length < MAX_INVALID_SNAPSHOT_IDS &&
          !invalidSnapshotIds.includes(snapshotId)
        ) {
          invalidSnapshotIds.push(snapshotId)
        }
        return []
      }
      return [parsed.data]
    })
    : []
  const warnings: CodevalancheWorkspaceSnapshotWarning[] = invalidEntryCount > 0
    ? [{
        code: "snapshot_index_entries_invalid",
        invalidEntryCount,
        invalidSnapshotIds,
        omittedInvalidEntryCount: invalidEntryCount - invalidSnapshotIds.length,
      }]
    : []

  return {
    workspaceId: input.workspaceId,
    snapshots,
    retentionReceipt: null,
    warnings,
  }
}

function readInvalidSnapshotId(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const id = (value as { id?: unknown }).id
  return typeof id === "string" && id.length > 0 ? id : null
}

export async function readWorkspaceSnapshotDetail(input: {
  workspaceId: string
  workspaceRoot: string
  snapshotId: string
}): Promise<CodevalancheWorkspaceSnapshotDetail> {
  const detailPath = getWorkspaceSnapshotDetailPath(input.workspaceRoot, input.snapshotId)
  const source = await fs.readFile(/*turbopackIgnore: true*/ detailPath, "utf8")
  const detail = CodevalancheWorkspaceSnapshotDetailSchema.parse(JSON.parse(source))

  if (detail.id !== input.snapshotId) {
    throw new WorkspaceSnapshotIntegrityError(
      "snapshot_detail_identity_mismatch",
      input.snapshotId,
    )
  }
  if (detail.workspaceId !== input.workspaceId) {
    throw new Error(`Snapshot ${input.snapshotId} does not belong to workspace ${input.workspaceId}.`)
  }

  return detail
}

export async function readVerifiedWorkspaceSnapshotDetail(input: {
  workspaceId: string
  workspaceRoot: string
  snapshotId: string
}) {
  const detail = await readWorkspaceSnapshotDetail(input)
  const index = await readWorkspaceSnapshotIndex(input)
  const summary = index.snapshots.find((snapshot) => snapshot.id === input.snapshotId)
  if (!summary?.detailSha256) {
    throw new WorkspaceSnapshotIntegrityError(
      "snapshot_detail_integrity_unknown",
      input.snapshotId,
    )
  }

  const detailSha256 = hashWorkspaceSnapshotDetail(detail)
  if (summary.detailSha256 !== detailSha256) {
    throw new WorkspaceSnapshotIntegrityError(
      "snapshot_detail_integrity_mismatch",
      input.snapshotId,
    )
  }
  return { detail, detailSha256 }
}

export async function recordWorkspaceSnapshot(input: {
  workspaceId: string
  workspaceRoot: string
  source: CodevalancheWorkspaceActivitySource
  actor: CodevalancheWorkspaceActivityActor
  summary: string
  files: CodevalancheWorkspaceSnapshotFile[]
  turnId?: string | null
  createdAt?: string
}): Promise<CodevalancheWorkspaceSnapshotSummary & {
  retentionReceipt: CodevalancheWorkspaceSnapshotRetentionReceipt | null
}> {
  if (input.files.length === 0) {
    throw new WorkspaceSnapshotRecordError("snapshot_record_files_required")
  }
  const createdAt = input.createdAt || new Date().toISOString()
  const parsedDetail = CodevalancheWorkspaceSnapshotDetailSchema.safeParse({
    id: `cwsn_${randomUUID()}`,
    workspaceId: input.workspaceId,
    source: input.source,
    actor: input.actor,
    summary: input.summary,
    changedPaths: input.files.map((file) => file.path),
    fileCount: input.files.length,
    turnId: input.turnId ?? null,
    createdAt,
    files: input.files,
    ...resolveWorkspaceSessionActorMetadata(),
  })
  if (!parsedDetail.success) {
    throw new WorkspaceSnapshotRecordError("snapshot_record_invalid", {
      cause: parsedDetail.error,
    })
  }
  const detail = parsedDetail.data
  const detailSha256 = hashWorkspaceSnapshotDetail(detail)

  const index = await readWorkspaceSnapshotIndex({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
  })
  const trimmed = [...index.snapshots, toSnapshotSummary(detail, detailSha256)]
  const removed = trimmed.length > MAX_SNAPSHOTS
    ? trimmed.slice(0, trimmed.length - MAX_SNAPSHOTS)
    : []
  const retentionReceipt: CodevalancheWorkspaceSnapshotRetentionReceipt | null = removed.length > 0
    ? {
        evictedCount: removed.length,
        evictedSnapshotIds: removed.map((snapshot) => snapshot.id),
        cleanupState: "complete",
        cleanupFailedSnapshotIds: [],
      }
    : null
  const pendingRetentionReceipt: CodevalancheWorkspaceSnapshotRetentionReceipt | null = retentionReceipt
    ? {
        ...retentionReceipt,
        cleanupState: "incomplete",
        cleanupFailedSnapshotIds: retentionReceipt.evictedSnapshotIds,
      }
    : null
  const pendingWarning = pendingRetentionReceipt
    ? toRetentionCleanupWarning(pendingRetentionReceipt)
    : null
  const nextIndex: CodevalancheWorkspaceSnapshotIndex = {
    workspaceId: input.workspaceId,
    snapshots: trimmed.slice(-MAX_SNAPSHOTS),
    retentionReceipt: pendingRetentionReceipt ?? index.retentionReceipt,
    warnings: pendingWarning
      ? [...index.warnings, pendingWarning].slice(-MAX_SNAPSHOT_WARNINGS)
      : index.warnings,
  }

  await ensureCodevalancheWorkspaceInternalMetadataDirectory(input.workspaceRoot, SNAPSHOTS_DIRNAME)
  const detailPath = getWorkspaceSnapshotDetailPath(input.workspaceRoot, detail.id)
  await writeJsonFileAtomic(detailPath, detail)
  try {
    await writeJsonFileAtomic(getWorkspaceSnapshotIndexPath(input.workspaceRoot), nextIndex)
  } catch (error) {
    const orphanedDetailIds: string[] = []
    try {
      await fs.unlink(/*turbopackIgnore: true*/ detailPath)
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException)?.code !== "ENOENT") {
        orphanedDetailIds.push(detail.id)
      }
    }
    throw new WorkspaceSnapshotRecordError("snapshot_index_write_failed", {
      orphanedDetailIds,
      cause: error,
    })
  }

  const cleanupFailedSnapshotIds: string[] = []
  await Promise.all(removed.map(async (snapshot) => {
    try {
      await fs.unlink(/*turbopackIgnore: true*/ getWorkspaceSnapshotDetailPath(input.workspaceRoot, snapshot.id))
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        cleanupFailedSnapshotIds.push(snapshot.id)
      }
    }
  }))

  let finalRetentionReceipt = retentionReceipt
  if (retentionReceipt) {
    const measuredRetentionReceipt: CodevalancheWorkspaceSnapshotRetentionReceipt =
      cleanupFailedSnapshotIds.length > 0
        ? {
            ...retentionReceipt,
            cleanupState: "incomplete",
            cleanupFailedSnapshotIds: cleanupFailedSnapshotIds.sort(),
          }
        : retentionReceipt
    const measuredWarning = measuredRetentionReceipt.cleanupState === "incomplete"
      ? toRetentionCleanupWarning(measuredRetentionReceipt)
      : null
    try {
      await writeJsonFileAtomic(getWorkspaceSnapshotIndexPath(input.workspaceRoot), {
        ...nextIndex,
        retentionReceipt: measuredRetentionReceipt,
        warnings: measuredWarning
          ? [...index.warnings, measuredWarning].slice(-MAX_SNAPSHOT_WARNINGS)
          : index.warnings,
      } satisfies CodevalancheWorkspaceSnapshotIndex)
      finalRetentionReceipt = measuredRetentionReceipt
    } catch {
      finalRetentionReceipt = pendingRetentionReceipt
    }
  }

  return {
    ...toSnapshotSummary(detail, detailSha256),
    retentionReceipt: finalRetentionReceipt,
  }
}

function toRetentionCleanupWarning(
  receipt: CodevalancheWorkspaceSnapshotRetentionReceipt,
): CodevalancheWorkspaceSnapshotWarning {
  return {
    code: "snapshot_retention_cleanup_incomplete",
    evictedCount: receipt.evictedCount,
    evictedSnapshotIds: receipt.evictedSnapshotIds,
    cleanupFailedSnapshotIds: receipt.cleanupFailedSnapshotIds,
  }
}

function toSnapshotSummary(
  detail: CodevalancheWorkspaceSnapshotDetail,
  detailSha256: string,
): CodevalancheWorkspaceSnapshotSummary {
  return {
    id: detail.id,
    workspaceId: detail.workspaceId,
    source: detail.source,
    actor: detail.actor,
    summary: detail.summary,
    changedPaths: detail.changedPaths,
    fileCount: detail.fileCount,
    turnId: detail.turnId,
    createdAt: detail.createdAt,
    detailSha256,
  }
}

function hashWorkspaceSnapshotDetail(detail: CodevalancheWorkspaceSnapshotDetail) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeSnapshotValue(detail)), "utf8")
    .digest("hex")
}

function canonicalizeSnapshotValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeSnapshotValue)
  }
  if (!value || typeof value !== "object") {
    return value
  }
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalizeSnapshotValue(child)]),
  )
}

function getWorkspaceSnapshotIndexPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, SNAPSHOTS_DIRNAME, SNAPSHOT_INDEX_FILENAME)
}

function getWorkspaceSnapshotDetailPath(workspaceRoot: string, snapshotId: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, SNAPSHOTS_DIRNAME, `${snapshotId}.json`)
}
