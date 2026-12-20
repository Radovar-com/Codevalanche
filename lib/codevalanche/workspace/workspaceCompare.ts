import { createHash } from "node:crypto"

import {
  type CodevalancheWorkspaceCompareRef,
  type CodevalancheWorkspaceCompareResult,
  type CodevalancheWorkspaceFileDiff,
} from "./workspaceSchemas.ts"
import { createWorkspaceIndexService } from "./codeIntelligence/workspaceIndexService.ts"
import { buildCodevalancheWorkspaceDiffReadModel } from "./workspaceDiffReadModel.ts"
import { issueWorkspaceSelectiveApplyReceipt } from "./workspaceSelectiveApplyReceipt.ts"
import {
  materializeCodevalancheWorkspaceSelectiveHunks,
  materializeCodevalancheWorkspaceWholeFileSelectiveAction,
  type CodevalancheWorkspaceHunkChoice,
} from "./workspaceSelectiveHunkApply.ts"
import { readWorkspaceSnapshotDetail, readWorkspaceSnapshotIndex } from "./workspaceSnapshots.ts"
import {
  assertCodevalancheWorkspaceAgentReadablePath,
  isCodevalancheWorkspaceAgentReadablePath,
} from "./workspacePathPolicy.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"

export async function buildWorkspaceCompare(input: {
  workspaceId: string
  base: { type: "current" | "snapshot"; snapshotId?: string | null }
  target: { type: "current" | "snapshot"; snapshotId?: string | null }
  includeUnchanged?: boolean
  includeSystemFiles?: boolean
  /** Read-only presentation of the same bytes; see `buildWorkspaceFileDiff`. */
  ignoreWhitespace?: boolean
}): Promise<CodevalancheWorkspaceCompareResult> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const [baseFiles, targetFiles] = await Promise.all([
    resolveWorkspaceCompareSide({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      ...input.base,
    }),
    resolveWorkspaceCompareSide({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      ...input.target,
    }),
  ])

  const pathSet = deriveComparisonPathSet({
    base: baseFiles,
    target: targetFiles,
    includeSystemFiles: input.includeSystemFiles ?? true,
  })

  const files = Array.from(pathSet)
    .sort((left, right) => left.localeCompare(right))
    .map((filePath) => buildWorkspaceFileDiff({
      path: filePath,
      beforeContent: baseFiles.byPath.get(filePath) ?? null,
      afterContent: targetFiles.byPath.get(filePath) ?? null,
      ignoreWhitespace: input.ignoreWhitespace === true,
    }))

  const summary = {
    addedFileCount: files.filter((file) => file.status === "added").length,
    removedFileCount: files.filter((file) => file.status === "removed").length,
    modifiedFileCount: files.filter((file) => file.status === "modified").length,
    unchangedFileCount: files.filter((file) => file.status === "unchanged").length,
    changedFileCount: files.filter((file) => file.status !== "unchanged").length,
  }

  return {
    workspaceId: workspace.id,
    base: baseFiles.ref,
    target: targetFiles.ref,
    summary,
    files: input.includeUnchanged ? files : files.filter((file) => file.status !== "unchanged"),
    createdAt: new Date().toISOString(),
  }
}

export async function buildWorkspaceLatestReviewCompare(
  workspaceId: string,
): Promise<CodevalancheWorkspaceCompareResult | null> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const snapshotIndex = await readWorkspaceSnapshotIndex({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
  })
  const baselineSnapshot =
    snapshotIndex.snapshots.at(-2) ||
    snapshotIndex.snapshots.at(-1) ||
    null

  if (!baselineSnapshot) {
    return null
  }

  return buildWorkspaceCompare({
    workspaceId: workspace.id,
    base: {
      type: "snapshot",
      snapshotId: baselineSnapshot.id,
    },
    target: {
      type: "current",
    },
    includeSystemFiles: false,
  })
}

export async function buildWorkspaceSelectiveHunkProposal(input: {
  workspaceId: string
  conversationId: string
  runId: string
  snapshotId: string
  path: string
  diffSha256: string
  choices: readonly CodevalancheWorkspaceHunkChoice[]
}) {
  if (typeof input.runId !== "string" || !input.runId) {
    throw new Error("Selective hunk apply requires the exact run identity.")
  }
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const relativePath = assertCodevalancheWorkspaceAgentReadablePath(input.path)
  const [baseFiles, targetFiles] = await Promise.all([
    resolveWorkspaceCompareSide({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      type: "snapshot",
      snapshotId: input.snapshotId,
    }),
    resolveWorkspaceCompareSide({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      type: "current",
    }),
  ])
  const beforeContent = baseFiles.byPath.get(relativePath) ?? null
  const afterContent = targetFiles.byPath.get(relativePath) ?? null
  if (beforeContent === null && afterContent === null) {
    throw new Error("Selective hunk apply requires a file present in the compared snapshot or workspace.")
  }

  if (typeof beforeContent === "string" && typeof afterContent === "string") {
    const materialization = materializeCodevalancheWorkspaceSelectiveHunks({
      path: relativePath,
      beforeContent,
      afterContent,
      expectedDiffSha256: input.diffSha256,
      choices: input.choices,
    })
    const receipt = issueWorkspaceSelectiveApplyReceipt({
      workspaceId: workspace.id,
      conversationId: input.conversationId,
      runId: input.runId,
      path: relativePath,
      snapshotId: input.snapshotId,
      action: "write",
      diffSha256: materialization.diffSha256,
      beforeSha256: materialization.beforeSha256,
      afterSha256: materialization.afterSha256,
      hunkIds: materialization.hunkIds,
      choices: input.choices,
      proposalContentSha256: hashWorkspaceCompareContent(materialization.content),
      expectedPreviousContentSha256: materialization.expectedPreviousContentSha256,
    })

    return {
      action: "write" as const,
      path: relativePath,
      content: materialization.content,
      expectedPreviousContentSha256: materialization.expectedPreviousContentSha256,
      diffSha256: materialization.diffSha256,
      receipt,
    }
  }

  const wholeFile = materializeCodevalancheWorkspaceWholeFileSelectiveAction({
    path: relativePath,
    beforeContent,
    afterContent,
    expectedDiffSha256: input.diffSha256,
    choices: input.choices,
  })

  if (wholeFile.action === "none") {
    return {
      action: "none" as const,
      path: relativePath,
      diffSha256: wholeFile.diffSha256,
    }
  }

  if (wholeFile.action === "delete") {
    const receipt = issueWorkspaceSelectiveApplyReceipt({
      workspaceId: workspace.id,
      conversationId: input.conversationId,
      runId: input.runId,
      path: relativePath,
      snapshotId: input.snapshotId,
      action: "delete",
      diffSha256: wholeFile.diffSha256,
      beforeSha256: wholeFile.beforeSha256,
      afterSha256: wholeFile.afterSha256,
      hunkIds: wholeFile.hunkIds,
      choices: input.choices,
      proposalContentSha256: null,
      expectedPreviousContentSha256: wholeFile.expectedContentSha256!,
    })
    return {
      action: "delete" as const,
      path: relativePath,
      expectedContentSha256: wholeFile.expectedContentSha256!,
      diffSha256: wholeFile.diffSha256,
      receipt,
    }
  }

  const receipt = issueWorkspaceSelectiveApplyReceipt({
    workspaceId: workspace.id,
    conversationId: input.conversationId,
    runId: input.runId,
    path: relativePath,
    snapshotId: input.snapshotId,
    action: "create",
    diffSha256: wholeFile.diffSha256,
    beforeSha256: wholeFile.beforeSha256,
    afterSha256: wholeFile.afterSha256,
    hunkIds: wholeFile.hunkIds,
    choices: input.choices,
    proposalContentSha256: hashWorkspaceCompareContent(wholeFile.content!),
    expectedPreviousContentSha256: "absent",
  })
  return {
    action: "create" as const,
    path: relativePath,
    content: wholeFile.content!,
    expectedPreviousContentSha256: "absent" as const,
    diffSha256: wholeFile.diffSha256,
    receipt,
  }
}

function deriveComparisonPathSet(input: {
  base: Awaited<ReturnType<typeof resolveWorkspaceCompareSide>>
  target: Awaited<ReturnType<typeof resolveWorkspaceCompareSide>>
  includeSystemFiles: boolean
}) {
  const paths = [
    ...input.base.files.map((file) => file.path),
    ...input.target.files.map((file) => file.path),
  ]
  return new Set<string>(input.includeSystemFiles ? paths : paths.filter((filePath) => !isWorkspaceCompareSystemFile(filePath)))
}

function isWorkspaceCompareSystemFile(filePath: string) {
  return filePath === "next-env.d.ts" || filePath.endsWith(".tsbuildinfo")
}

async function resolveWorkspaceCompareSide(input: {
  workspaceId: string
  workspaceRoot: string
  type: "current" | "snapshot"
  snapshotId?: string | null
}): Promise<{
  ref: CodevalancheWorkspaceCompareRef
  files: Array<{ path: string; content: string | null }>
  byPath: Map<string, string | null>
}> {
  if (input.type === "current") {
    const index = await createWorkspaceIndexService().indexWorkspace({ workspaceRoot: input.workspaceRoot })
    const files = index.files.map((file) => ({
      path: file.path,
      content: file.content,
    }))
    return {
      ref: {
        type: "current",
        snapshotId: null,
        label: "Current workspace",
      },
      files,
      byPath: new Map(files.map((file) => [file.path, file.content])),
    }
  }

  if (!input.snapshotId) {
    throw new Error("Snapshot compare side requires a snapshotId.")
  }

  const snapshot = await readWorkspaceSnapshotDetail({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    snapshotId: input.snapshotId,
  })
  const files = await reconstructSnapshotWorkspaceFiles({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    snapshotId: snapshot.id,
  })

  return {
    ref: {
      type: "snapshot",
      snapshotId: snapshot.id,
      label: `Snapshot ${snapshot.id.slice(0, 12)}`,
    },
    files,
    byPath: new Map(files.map((file) => [file.path, file.content])),
  }
}

async function reconstructSnapshotWorkspaceFiles(input: {
  workspaceId: string
  workspaceRoot: string
  snapshotId: string
}) {
  const snapshotIndex = await readWorkspaceSnapshotIndex({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
  })
  const snapshotPosition = snapshotIndex.snapshots.findIndex((snapshot) => snapshot.id === input.snapshotId)
  if (snapshotPosition < 0) {
    throw new Error(`Snapshot ${input.snapshotId} was not found in workspace ${input.workspaceId}.`)
  }

  const byPath = new Map<string, string>()
  for (const snapshot of snapshotIndex.snapshots.slice(0, snapshotPosition + 1)) {
    const detail = await readWorkspaceSnapshotDetail({
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      snapshotId: snapshot.id,
    })
    for (const file of detail.files) {
      if (!isCodevalancheWorkspaceAgentReadablePath(file.path)) {
        continue
      }
      if (file.content === null) {
        byPath.delete(file.path)
      } else {
        byPath.set(file.path, file.content)
      }
    }
  }

  return Array.from(byPath.entries())
    .sort(([leftPath], [rightPath]) => leftPath.localeCompare(rightPath))
    .map(([filePath, content]) => ({
      path: filePath,
      content,
    }))
}

export function buildWorkspaceFileDiff(input: {
  path: string
  beforeContent: string | null
  afterContent: string | null
  /**
   * Compare lines whitespace-insensitively. Off unless a read surface asked,
   * and never set by the selective-apply path — see the note on
   * `buildCodevalancheWorkspaceDiffReadModel`.
   */
  ignoreWhitespace?: boolean
}): CodevalancheWorkspaceFileDiff {
  return {
    path: input.path,
    ...buildCodevalancheWorkspaceDiffReadModel(input),
  }
}

function hashWorkspaceCompareContent(content: string) {
  return createHash("sha256").update(content, "utf8").digest("hex")
}
