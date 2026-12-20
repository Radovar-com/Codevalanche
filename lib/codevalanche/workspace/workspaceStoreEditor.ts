/**
 * EDITOR OPERATIONS (Lot 7A.3).
 *
 * Everything that changes a file in a workspace: write, create from template,
 * duplicate, rename, delete, the locked mutation they all funnel through, and
 * the snapshot restore that reuses it.
 *
 * Split out of workspaceStore.ts, which is now the compatible facade. There is
 * still exactly ONE writer and one authorization path: every operation here
 * reaches disk through applyCodevalancheWorkspaceMutation, under the same
 * mutation lock, the same grant lease and the same audit.
 */

import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { ensureCodevalancheAppStateExcludedFromGit } from "./git/codevalancheAppStateGitExclude.ts"
import type { CodevalancheAuthorityGrant } from "../../agent/codevalancheAuthorityGrant.ts"
import {
  type CodevalancheWorkspaceActivityActor,
  type CodevalancheWorkspaceActivitySource,
  type CodevalancheWorkspaceAssistantFileChange,
  type CodevalancheWorkspaceFileTemplateId,
  type CodevalancheWorkspaceSnapshotConflictAuthority,
  type CodevalancheWorkspaceSnapshotFile,
} from "./workspaceSchemas.ts"
import { recordWorkspaceActivity } from "./workspaceActivity.ts"
import { writeFileAtomic } from "./workspaceAtomicWrite.ts"
import { maybeTriggerWorkspaceDurabilityFailpoint } from "./workspaceDurabilityFailpoints.ts"
import { buildWorkspaceFileChangeSummary } from "./workspaceFileChanges.ts"
import { buildCodevalancheWorkspaceFileTemplate } from "./workspaceFileTemplates.ts"
import { invalidateCodevalancheGitStatusCache } from "./git/gitStatusCacheRegistry.ts"
import { commitWorkspaceGitSnapshot } from "./workspaceGit.ts"
import { assertProtectedWorkspaceMutationHasAuthorityGrant } from "./workspaceMutationAuthority.ts"
import {
  assertWorkspaceMutationPreimagesFresh,
  hashWorkspaceFileBytesSha256,
  normalizeWorkspaceMutationExpectedPreimage,
  WorkspaceMutationStalePreimageError,
} from "./workspaceMutationFileTransaction.ts"
import { assertCodevalancheStudioMutationRiskIsAuthorized, withCodevalancheStudioMutationGrantCommitLease } from "./studioAgentLoopMutationAuthority.ts"
import { buildWorkspaceMutationReceipt, type CodevalancheWorkspaceMutationReceipt } from "./workspaceMutationReceipt.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { buildCodevalancheRecoveryReport, buildReportFromMutationReceipt } from "./recoveryReport.ts"
import {
  codeMutationPolicy,
  snapshotRestoreMutationPolicy,
  type CodevalancheWorkspaceMutationPolicy,
} from "./workspaceMutationPolicy.ts"
import { assertFileMutationAuditContext, emitFileMutationAuditEvents } from "./workspaceMutationAudit.ts"
import {
  assertCodevalancheWorkspaceAgentReadablePath,
  assertCodevalancheWorkspaceBootstrapWritablePath,
  assertCodevalancheWorkspaceProjectMutationPath,
  normalizeCodevalancheWorkspaceRelativePath,
} from "./workspacePathPolicy.ts"
import { readVerifiedWorkspaceSnapshotDetail, recordWorkspaceSnapshot } from "./workspaceSnapshots.ts"
import {
  assertWorkspaceFileDoesNotExist,
  readRequiredWorkspaceFile,
  readRequiredWorkspaceFileBytes,
  readWorkspaceFileBytesIfExists,
  readWorkspaceFileIfExists,
  prepareContainedWorkspaceWritePath,
  resolveWorkspaceFilePath,
} from "./workspaceStoreFileTree.ts"
import { CodevalancheWorkspaceNonUtf8FileError, decodeWorkspaceFileTextOrRefuse, isLosslessUtf8WorkspaceFileContent } from "./workspaceTextEncoding.ts"
import { applyCodevalancheWorkspaceMutationWithRustKernel } from "./workspaceMutationEngine.ts"
import { withCodevalancheWorkspaceFileLease } from "../../agent/codevalancheAgentRunLease.ts"
import type { CodevalancheWorkspaceManifest } from "./workspaceTypes.ts"
import { assertWorkspaceGeneratedWritesConformAtRoot } from "./workspaceGeneratedWriteConformance.ts"
import {
  getCodevalancheWorkspace,
} from "./workspaceStoreRegistry.ts"
import {
  inspectWorkspaceDurabilityBeforeMutation,
  writeWorkspaceManifest,
} from "./workspaceStoreManifest.ts"

export async function writeCodevalancheWorkspaceFile(input: {
  workspaceId: string
  relativePath: string
  content: string
  expectedPreviousContentSha256?: string | "absent" | null
  recordActivity?: boolean
  activitySummary?: string
  activityActor?: "user" | "assistant" | "system"
  activityTurnId?: string | null
}): Promise<{
  workspace: CodevalancheWorkspaceManifest
  // The O9 mutation receipt for this save; null only on the internal
  // seed path that bypasses activity recording.
  mutationReceipt: CodevalancheWorkspaceMutationReceipt | null
  createdAt: string
}> {
  if (input.recordActivity === false) {
    const workspace = await getCodevalancheWorkspace(input.workspaceId)
    const relativePath = assertCodevalancheWorkspaceInternalSeedWritablePath(input.relativePath)
    // This seed branch bypasses applyCodevalancheWorkspaceMutation, so it must carry
    // its own last-instant containment: `recordActivity` is caller-supplied, and
    // a caller-selected branch must not be the cheaper one to attack.
    const containedFilePath = await prepareContainedWorkspaceWritePath({
      workspaceRoot: workspace.rootDir,
      relativePath,
      expectedFilePath: resolveWorkspaceFilePath(workspace.rootDir, relativePath),
      createParentDirectory: true,
    })
    await writeFileAtomic(containedFilePath, input.content)

    const updatedManifest: CodevalancheWorkspaceManifest = {
      ...workspace,
      updatedAt: new Date().toISOString(),
    }
    await writeWorkspaceManifest(updatedManifest)
    return { workspace: updatedManifest, mutationReceipt: null, createdAt: updatedManifest.updatedAt }
  }

  // Files is a human-facing editor surface, but it must retain the same
  // secret/internal-path boundary as reads and file operations. Keep this at
  // the storage boundary so an internal caller cannot bypass the route guard.
  const relativePath = assertCodevalancheWorkspaceAgentReadablePath(input.relativePath)

  const mutation = await applyCodevalancheWorkspaceMutation({
    workspaceId: input.workspaceId,
    files: [
      {
        relativePath,
        content: input.content,
        expectedPreviousContentSha256: input.expectedPreviousContentSha256 ?? null,
      },
    ],
    source: "file_save",
    actor: input.activityActor || "user",
    summary: input.activitySummary || `Saved ${relativePath}.`,
    turnId: input.activityTurnId ?? null,
    conformancePolicy: codeMutationPolicy(`workspace file save for ${relativePath}`),
  })

  return {
    workspace: mutation.workspace,
    mutationReceipt: mutation.mutationReceipt,
    createdAt: mutation.createdAt,
  }
}

export async function createCodevalancheWorkspaceFileFromTemplate(input: {
  workspaceId: string
  relativePath: string
  templateId: CodevalancheWorkspaceFileTemplateId
  title?: string
}): Promise<{
  workspace: CodevalancheWorkspaceManifest
  path: string
  content: string
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  createdAt: string
}> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const relativePath = assertCodevalancheWorkspaceAgentReadablePath(input.relativePath)
  const filePath = resolveWorkspaceFilePath(workspace.rootDir, relativePath)
  const existingContent = await readWorkspaceFileIfExists(filePath)

  if (existingContent !== null) {
    throw new Error(`Workspace file already exists: ${relativePath}`)
  }

  const content = buildCodevalancheWorkspaceFileTemplate({
    path: relativePath,
    templateId: input.templateId,
    title: input.title,
    workspaceName: workspace.name,
  })
  let mutation: CodevalancheWorkspaceMutationResult
  try {
    mutation = await applyCodevalancheWorkspaceMutation({
      workspaceId: workspace.id,
      files: [
        {
          relativePath,
          content,
          expectedPreviousContentSha256: "absent",
        },
      ],
      source: "file_save",
      actor: "user",
      summary: `Created ${relativePath} from ${input.templateId} template.`,
      conformancePolicy: codeMutationPolicy(`workspace template create for ${relativePath}`),
    })
  } catch (error) {
    if (
      error instanceof WorkspaceMutationStalePreimageError
      && error.relativePath === relativePath
      && error.expected === "absent"
    ) {
      throw new Error(`Workspace file already exists: ${relativePath}`, { cause: error })
    }
    throw error
  }

  return {
    workspace: mutation.workspace,
    path: relativePath,
    content,
    fileChanges: mutation.fileChanges,
    createdAt: mutation.createdAt,
  }
}

export async function duplicateCodevalancheWorkspaceFile(input: {
  workspaceId: string
  sourcePath: string
  targetPath: string
}): Promise<{
  workspace: CodevalancheWorkspaceManifest
  path: string
  content: string
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  createdAt: string
}> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const sourcePath = assertCodevalancheWorkspaceAgentReadablePath(input.sourcePath)
  const targetPath = assertCodevalancheWorkspaceAgentReadablePath(input.targetPath)

  if (sourcePath === targetPath) {
    throw new Error("Duplicate target path must be different from source path.")
  }

  const sourceContent = await readRequiredWorkspaceFile(workspace.rootDir, sourcePath)
  await assertWorkspaceFileDoesNotExist(workspace.rootDir, targetPath)

  let mutation: CodevalancheWorkspaceMutationResult
  try {
    mutation = await applyCodevalancheWorkspaceMutation({
      workspaceId: workspace.id,
      files: [
        {
          relativePath: targetPath,
          content: sourceContent,
          expectedPreviousContentSha256: "absent",
        },
      ],
      source: "file_operation",
      actor: "user",
      summary: `Duplicated ${sourcePath} to ${targetPath}.`,
      conformancePolicy: codeMutationPolicy(`workspace file duplicate from ${sourcePath} to ${targetPath}`),
    })
  } catch (error) {
    if (
      error instanceof WorkspaceMutationStalePreimageError
      && error.relativePath === targetPath
      && error.expected === "absent"
    ) {
      throw new Error(`Workspace file already exists: ${targetPath}`, { cause: error })
    }
    throw error
  }

  return {
    workspace: mutation.workspace,
    path: targetPath,
    content: sourceContent,
    fileChanges: mutation.fileChanges,
    createdAt: mutation.createdAt,
  }
}

export async function renameCodevalancheWorkspaceFile(input: {
  workspaceId: string
  sourcePath: string
  targetPath: string
}): Promise<{
  workspace: CodevalancheWorkspaceManifest
  path: string
  content: string
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  createdAt: string
}> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const sourcePath = assertCodevalancheWorkspaceAgentReadablePath(input.sourcePath)
  const targetPath = assertCodevalancheWorkspaceAgentReadablePath(input.targetPath)

  if (sourcePath === targetPath) {
    throw new Error("Rename target path must be different from source path.")
  }

  // Astra F1 (audit 25 Sep): the rename carries the state the person renamed.
  // The read and the target check happen before the locked mutation, so the
  // kernel must compare against THEM: the source bytes as read, and the target
  // absent. Without these preconditions an edit made in between was deleted
  // with the old path (the target got the old text) and a target created in
  // between was overwritten.
  const sourceBytes = await readRequiredWorkspaceFileBytes(workspace.rootDir, sourcePath)
  const sourceContent = decodeWorkspaceFileTextOrRefuse(sourceBytes, sourcePath)
  const sourceSha256 = hashWorkspaceFileBytesSha256(sourceBytes)
  // Windows may resolve both spellings to the same file. Two distinct kernel
  // transactions avoid the normalized-path duplicate guard without weakening it.
  // A case-sensitive directory containing a distinct target still refuses it.
  if (process.platform === "win32" && sourcePath.toLowerCase() === targetPath.toLowerCase()) {
    const sourceFile = resolveWorkspaceFilePath(workspace.rootDir, sourcePath)
    const targetFile = resolveWorkspaceFilePath(workspace.rootDir, targetPath)
    const targetStat = await fs.stat(targetFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    const sourceStat = await fs.stat(sourceFile)
    const names = await fs.readdir(path.dirname(targetFile))
    if (targetStat && sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino
      && !names.includes(path.basename(targetPath))) {
      return withCodevalancheWorkspaceMutationLock(workspace.id, () => withCodevalancheWorkspaceFileLease({
        workspaceRoot: workspace.rootDir,
        fn: async () => {
          const temporaryPath = path.posix.join(path.posix.dirname(sourcePath), `cv-rename-${randomUUID()}-${path.posix.basename(sourcePath)}`)
          const run = async (files: CodevalancheWorkspaceMutationInput["files"], currentWorkspace: CodevalancheWorkspaceManifest) => {
            const mutationInput = normalizeCodevalancheWorkspaceMutationInput({
              workspaceId: workspace.id, files, source: "file_operation", actor: "user",
              summary: `Renamed ${sourcePath} to ${targetPath}.`,
              conformancePolicy: codeMutationPolicy(`workspace file rename from ${sourcePath} to ${targetPath}`),
            })
            assertFileMutationAuditContext(mutationInput.conformancePolicy)
            return applyCodevalancheWorkspaceMutationLocked(mutationInput, currentWorkspace)
          }
          const first = await run([
            { relativePath: sourcePath, content: null, expectedPreviousContentSha256: sourceSha256 },
            { relativePath: temporaryPath, content: sourceContent, expectedPreviousContentSha256: "absent" },
          ], workspace)
          try {
            const second = await run([
              { relativePath: temporaryPath, content: null, expectedPreviousContentSha256: sourceSha256 },
              { relativePath: targetPath, content: sourceContent, expectedPreviousContentSha256: "absent" },
            ], first.workspace)
            return {
              workspace: second.workspace, path: targetPath, content: sourceContent,
              fileChanges: [first.fileChanges[0]!, second.fileChanges[1]!], createdAt: second.createdAt,
            }
          } catch (error) {
            // The first transaction is durable. Preserve its visible temporary
            // file for recovery; never overwrite a concurrent target or edit.
            throw new Error(`Rename could not finish. Recover the file at ${temporaryPath}. ${error instanceof Error ? error.message : String(error)}`)
          }
        },
      }))
    }
  }
  await assertWorkspaceFileDoesNotExist(workspace.rootDir, targetPath)

  const mutation = await applyCodevalancheWorkspaceMutation({
    workspaceId: workspace.id,
    files: [
      {
        relativePath: sourcePath,
        content: null,
        expectedPreviousContentSha256: sourceSha256,
      },
      {
        relativePath: targetPath,
        content: sourceContent,
        expectedPreviousContentSha256: "absent",
      },
    ],
    source: "file_operation",
    actor: "user",
    summary: `Renamed ${sourcePath} to ${targetPath}.`,
    conformancePolicy: codeMutationPolicy(`workspace file rename from ${sourcePath} to ${targetPath}`),
  })

  return {
    workspace: mutation.workspace,
    path: targetPath,
    content: sourceContent,
    fileChanges: mutation.fileChanges,
    createdAt: mutation.createdAt,
  }
}

export async function deleteCodevalancheWorkspaceFile(input: {
  workspaceId: string
  relativePath: string
  // Optional CAS: when present, the delete succeeds only if the current file
  // bytes hash to this exact value (reviewed selective revert of an added
  // file). A concurrent external edit loses fail-closed in the kernel.
  expectedContentSha256?: string | null
}): Promise<{
  workspace: CodevalancheWorkspaceManifest
  path: string
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  createdAt: string
  mutationReceipt: CodevalancheWorkspaceMutationReceipt | null
}> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const relativePath = assertCodevalancheWorkspaceAgentReadablePath(input.relativePath)
  // Deleting needs no decode at all, so a file this product refuses to SHOW is
  // still a file the user can remove. The digest is over the bytes, which is
  // what the kernel re-hashes for the same baseline.
  const currentBytes = await readRequiredWorkspaceFileBytes(workspace.rootDir, relativePath)
  const expectedContentSha256 = input.expectedContentSha256
    ?? hashWorkspaceFileBytesSha256(currentBytes)

  const mutation = await applyCodevalancheWorkspaceMutation({
    workspaceId: workspace.id,
    files: [
      {
        relativePath,
        content: null,
        expectedPreviousContentSha256: expectedContentSha256,
      },
    ],
    source: "file_operation",
    actor: "user",
    summary: `Deleted ${relativePath}.`,
    conformancePolicy: codeMutationPolicy(`workspace file delete for ${relativePath}`),
  })

  return {
    workspace: mutation.workspace,
    path: relativePath,
    fileChanges: mutation.fileChanges,
    createdAt: mutation.createdAt,
    mutationReceipt: mutation.mutationReceipt,
  }
}

type CodevalancheWorkspaceMutationInput = {
  workspaceId: string
  /** An explicit capacity for the owner's complete operation Undo. */
  maxEdits?: number
  files: Array<{
    relativePath: string
    content: string | null
    expectedPreviousContentSha256?: string | "absent" | null
  }>
  source: CodevalancheWorkspaceActivitySource
  actor: CodevalancheWorkspaceActivityActor
  summary: string
  turnId?: string | null
  authorityGrant?: CodevalancheAuthorityGrant | null
  conformancePolicy: CodevalancheWorkspaceMutationPolicy
  serializedStateTransition?: {
    assertReady: () => Promise<void>
    commit: (result: CodevalancheWorkspaceMutationResult) => Promise<void>
  }
}

export type CodevalancheWorkspaceMutationPreimageReceipt = {
  files: CodevalancheWorkspaceSnapshotFile[]
  mutationReceipt: CodevalancheWorkspaceMutationReceipt | null
}

type CodevalancheWorkspaceMutationResult = {
  workspace: CodevalancheWorkspaceManifest
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  createdAt: string
  mutationReceipt: CodevalancheWorkspaceMutationReceipt | null
  preimageReceipt: CodevalancheWorkspaceMutationPreimageReceipt
}

export async function applyCodevalancheWorkspaceMutation(
  input: CodevalancheWorkspaceMutationInput,
): Promise<CodevalancheWorkspaceMutationResult> {
  if (input.files.length === 0) {
    throw new Error("Workspace mutation must include at least one file.")
  }
  const normalizedInput = normalizeCodevalancheWorkspaceMutationInput(input)
  assertFileMutationAuditContext(input.conformancePolicy)
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  assertProtectedWorkspaceMutationHasAuthorityGrant({ ...normalizedInput, workspace })
  return withCodevalancheWorkspaceMutationLock(workspace.id, async () => {
    await normalizedInput.serializedStateTransition?.assertReady()
    const result = await withCodevalancheWorkspaceFileLease({
      workspaceRoot: workspace.rootDir,
      fn: () => applyCodevalancheWorkspaceMutationLocked(normalizedInput, workspace),
    })
    await normalizedInput.serializedStateTransition?.commit(result)
    return result
  })
}

function normalizeCodevalancheWorkspaceMutationInput(
  input: CodevalancheWorkspaceMutationInput,
): CodevalancheWorkspaceMutationInput {
  const physicalTargets = new Set<string>()
  const files = input.files.map((file) => {
    const relativePath = assertCodevalancheWorkspaceProjectMutationPath(file.relativePath)
    const physicalTarget = process.platform === "win32"
      ? relativePath.toLowerCase()
      : relativePath
    if (physicalTargets.has(physicalTarget)) {
      throw new Error(`Duplicate normalized workspace mutation path: ${relativePath}`)
    }
    physicalTargets.add(physicalTarget)
    return {
      ...file,
      relativePath,
      expectedPreviousContentSha256: normalizeWorkspaceMutationExpectedPreimage(
        file.expectedPreviousContentSha256,
      ),
    }
  })
  return { ...input, files }
}

async function applyCodevalancheWorkspaceMutationLocked(
  input: CodevalancheWorkspaceMutationInput,
  workspace: CodevalancheWorkspaceManifest,
): Promise<CodevalancheWorkspaceMutationResult> {
  // Defense in depth: keep the assertion at the last write boundary too, even
  // though the public mutation entry point checks before acquiring a file lease.
  assertProtectedWorkspaceMutationHasAuthorityGrant({ ...input, workspace })
  for (const file of input.files) {
    assertCodevalancheWorkspaceProjectMutationPath(file.relativePath)
  }
  const pendingWrites = await Promise.all(input.files.map(async (file) => {
    const filePath = resolveWorkspaceFilePath(workspace.rootDir, file.relativePath)
    // BYTES, not `readFile(.., "utf8")`. The compare-and-swap baseline below
    // travels to the Rust kernel, which re-hashes the raw bytes on disk; a
    // digest taken over a decoded copy can never match for a file that is not
    // valid UTF-8, and that mismatch surfaced as an unreadable HTTP 500.
    const previousBytes = await readWorkspaceFileBytesIfExists(filePath)
    const previousContent = previousBytes === null ? null : previousBytes.toString("utf8")

    return {
      filePath,
      relativePath: file.relativePath,
      content: file.content,
      previousBytes,
      previousContent,
      previousContentSha256: previousBytes === null ? null : hashWorkspaceFileBytesSha256(previousBytes),
      expectedPreviousContentSha256: file.expectedPreviousContentSha256 ?? null,
    }
  }))

  assertWorkspaceMutationPreimagesFresh(pendingWrites)
  for (const pendingWrite of pendingWrites) {
    if (pendingWrite.content === null && pendingWrite.previousBytes === null) {
      throw new Error(`Workspace file does not exist: ${pendingWrite.relativePath}`)
    }
    // A REWRITE of bytes this product could never have shown is refused.
    //
    // The kernel's write intent carries a Rust `String`, so the only thing that
    // can be sent back is the utf8 decode -- with every undecodable byte already
    // replaced by U+FFFD. Letting that through is how "save a copy" produced a
    // corrupted duplicate and recorded it in the activity ledger as a completed
    // operation. A delete carries no content and is deliberately still allowed.
    if (
      pendingWrite.content !== null
      && pendingWrite.previousBytes !== null
      && !isLosslessUtf8WorkspaceFileContent(pendingWrite.previousBytes)
    ) {
      throw new CodevalancheWorkspaceNonUtf8FileError(pendingWrite.relativePath)
    }
  }
  const fileChanges = pendingWrites.map((pendingWrite) =>
    buildWorkspaceFileChangeSummary({
      path: pendingWrite.relativePath,
      previousContent: pendingWrite.previousContent,
      nextContent: pendingWrite.content,
    }),
  )
  const effectiveMutationEntries = pendingWrites
    .map((pendingWrite, index) => ({
      pendingWrite,
      fileChange: fileChanges[index]!,
    }))
    .filter((entry) => entry.fileChange.changeType !== "noop")

  if (effectiveMutationEntries.length === 0) {
    return {
      workspace,
      fileChanges: [],
      createdAt: new Date().toISOString(),
      mutationReceipt: null,
      preimageReceipt: {
        files: [],
        mutationReceipt: null,
      },
    }
  }
  // Risk is knowable only after the exact preimage and proposed content are in
  // hand. Admit it here, before conformance, journaling, or any filesystem
  // syscall. Edit mode auto-applies safe changes but receives a durable approval
  // request for high-risk paths; approved Ask/project-rule and Full grants pass.
  assertCodevalancheStudioMutationRiskIsAuthorized({
    authorityGrant: input.authorityGrant,
    workspaceId: workspace.id,
    files: effectiveMutationEntries.map((entry) => entry.pendingWrite),
  })
  // A text snapshot is useful only when it represents the whole prior state.
  // Binary deletion is exact, but must not offer a partial or lossy Reapply.
  const preMutationSnapshotFiles = effectiveMutationEntries.some(({ pendingWrite }) =>
    pendingWrite.previousBytes !== null && !isLosslessUtf8WorkspaceFileContent(pendingWrite.previousBytes)
  ) ? [] : effectiveMutationEntries.map(({ pendingWrite }) => ({
    ...buildWorkspaceFileChangeSummary({
      path: pendingWrite.relativePath,
      previousContent: null,
      nextContent: pendingWrite.previousContent,
    }),
    content: pendingWrite.previousContent,
  }))
  const conformanceFiles = effectiveMutationEntries
    .map((entry) => entry.pendingWrite)
    .filter((file): file is typeof file & { content: string } => file.content !== null)
    .map((file) => ({
      relativePath: file.relativePath,
      content: file.content,
    }))
  if (input.conformancePolicy.kind === "code" && conformanceFiles.length > 0) {
    await assertWorkspaceGeneratedWritesConformAtRoot({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      files: conformanceFiles,
      sourceLabel: input.conformancePolicy.sourceLabel,
      allowExistingBlockingIssues: input.conformancePolicy.allowExistingBlockingIssues,
    })
  }

  // Conformance stays outside the permission lease. The durable
  // journal/content/manifest transaction is linearized with revoke/Plan mode
  // through the exact same policy-store lock that owns this authorization.
  const committed = await withCodevalancheStudioMutationGrantCommitLease({
    authorityGrant: input.authorityGrant,
    workspaceId: workspace.id,
    turnId: input.turnId,
    commit: async () => {
      const createdAt = new Date().toISOString()

      // The durable half of the mutation — journal, staging, rename, rollback —
      // is performed by the Rust kernel. Everything above this
      // point (path policy, preimage freshness, authority, risk admission,
      // conformance and the commit lease) has already run. The native host is
      // the only executor; an unavailable or refusing host fails closed.
      assertWorkspaceMutationPathsDoNotOverlap(
        effectiveMutationEntries.map(({ pendingWrite }) => pendingWrite.relativePath),
      )
      for (const { pendingWrite } of effectiveMutationEntries) {
        // Containment stays in TypeScript as product authority and is repeated
        // by Rust at the syscall boundary. The preflight runs before any mkdir;
        // impossible overlapping batches were refused above without residue.
        await prepareContainedWorkspaceWritePath({
          workspaceRoot: workspace.rootDir,
          relativePath: pendingWrite.relativePath,
          expectedFilePath: pendingWrite.filePath,
          createParentDirectory: pendingWrite.content !== null,
        })
      }
      // A write is the one caller that must not proceed over an interrupted
      // transaction: the kernel's apply runs against whatever the last
      // process left in flight. Reads share a cached inspection; this one is
      // fresh and strict, every time.
      await ensureCodevalancheAppStateExcludedFromGit(workspace.rootDir)
      await inspectWorkspaceDurabilityBeforeMutation(workspace.rootDir)
      await applyCodevalancheWorkspaceMutationWithRustKernel({
        maxEdits: input.maxEdits,
        workspaceRoot: workspace.rootDir,
        batchId: input.turnId ?? `cwm-${createdAt}`,
        summary: input.summary,
        nowMs: Date.parse(createdAt),
        entries: effectiveMutationEntries.map(({ pendingWrite }) => ({
          relativePath: pendingWrite.relativePath,
          content: pendingWrite.content,
          // The buffer, so the engine's digest is the kernel's digest.
          previousContent: pendingWrite.previousBytes,
        })),
      })
      await maybeTriggerWorkspaceDurabilityFailpoint("after-content-before-manifest")
      const mutationReceipt = await buildWorkspaceMutationReceipt({
        createdAt,
        runId: input.turnId ?? null,
        entries: effectiveMutationEntries.map(({ pendingWrite }) => ({ ...pendingWrite })),
      })
      const updatedManifest: CodevalancheWorkspaceManifest = { ...workspace, updatedAt: createdAt }
      await writeWorkspaceManifest(updatedManifest)
      return { createdAt, mutationReceipt, updatedManifest }
    },
  })
  const { createdAt, mutationReceipt } = committed
  let updatedManifest = committed.updatedManifest

  // Working-tree bytes have changed. This is THE invalidation point for every
  // agent-side writer — the mutation executor, the patch engine, search/replace,
  // undo and the spec stores all reach the repository through this one door, so
  // invalidating here covers them by construction instead of by 21 remembered
  // call sites. The git-index doors in workspaceGit.ts invalidate separately
  // because they move the index without coming through here.
  invalidateCodevalancheGitStatusCache(workspace.rootDir)

  const effectiveFileChanges = effectiveMutationEntries.map((entry) => entry.fileChange)

  await recordWorkspaceActivity({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    source: input.source,
    actor: input.actor,
    summary: input.summary,
    fileChanges: effectiveFileChanges,
    turnId: input.turnId ?? null,
    createdAt,
  })
  await recordWorkspaceSnapshot({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    source: input.source,
    actor: input.actor,
    summary: input.summary,
    files: effectiveMutationEntries.map(({ pendingWrite, fileChange }) => ({
      ...fileChange,
      content: pendingWrite.content,
    })),
    turnId: input.turnId ?? null,
    createdAt,
  })
  emitFileMutationAuditEvents({
    workspaceId: workspace.id,
    fileChanges: effectiveFileChanges,
    policy: input.conformancePolicy,
  })

  if (updatedManifest.gitInitialized && updatedManifest.gitManagement === "codevalanche") {
    const latestCommitSha = await commitWorkspaceGitSnapshot({
      workspaceRoot: workspace.rootDir,
      message: input.summary,
      paths: effectiveFileChanges.map((change) => change.path),
      gitManagement: updatedManifest.gitManagement,
    })

    if (latestCommitSha) {
      updatedManifest = {
        ...updatedManifest,
        latestCommitSha,
      }
      await writeWorkspaceManifest(updatedManifest)
    }
  }

  return {
    workspace: updatedManifest,
    fileChanges: effectiveFileChanges,
    createdAt,
    mutationReceipt,
    preimageReceipt: {
      files: preMutationSnapshotFiles,
      mutationReceipt,
    },
  }
}

export class CodevalancheWorkspaceSnapshotRestoreRefusalError extends Error {
  readonly code:
    | "snapshot_restore_conflicts_unreviewed"
    | "snapshot_restore_conflict_authority_stale"
  readonly reviewedConflictAuthority: CodevalancheWorkspaceSnapshotConflictAuthority

  constructor(
    code:
      | "snapshot_restore_conflicts_unreviewed"
      | "snapshot_restore_conflict_authority_stale",
    authority: CodevalancheWorkspaceSnapshotConflictAuthority,
  ) {
    const reason = code === "snapshot_restore_conflicts_unreviewed"
      ? "current file conflicts require explicit reviewed overwrite authority"
      : "the reviewed conflict authority no longer matches the snapshot or current files"
    super(`${code}:${authority.snapshotId}:${reason}`)
    this.name = "CodevalancheWorkspaceSnapshotRestoreRefusalError"
    this.code = code
    this.reviewedConflictAuthority = authority
  }
}

type RestoreCodevalancheWorkspaceSnapshotInput = {
  workspaceId: string
  snapshotId: string
  maxEdits?: number
  reviewedConflictAuthority?: CodevalancheWorkspaceSnapshotConflictAuthority | null
}

export async function restoreCodevalancheWorkspaceSnapshot(
  input: RestoreCodevalancheWorkspaceSnapshotInput,
) {
  const restored = await restoreCodevalancheWorkspaceSnapshotWithPreimage(input)
  return restored.result
}

export async function restoreCodevalancheWorkspaceSnapshotWithPreimage(
  input: RestoreCodevalancheWorkspaceSnapshotInput,
) {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const verifiedSnapshot = await readVerifiedWorkspaceSnapshotDetail({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    snapshotId: input.snapshotId,
  })
  const snapshot = verifiedSnapshot.detail
  const currentStates = await Promise.all(snapshot.files.map(async (file) => {
    assertCodevalancheWorkspaceProjectMutationPath(file.path)
    const currentContent = await readWorkspaceFileIfExists(
      resolveWorkspaceFilePath(workspace.rootDir, file.path),
    )
    return {
      path: file.path,
      currentContentSha256: hashNullableWorkspaceContent(currentContent),
      snapshotContentSha256: hashNullableWorkspaceContent(file.content),
    }
  }))
  const conflicts = currentStates
    .filter((state) => state.currentContentSha256 !== state.snapshotContentSha256)
    .map((state) => ({
      path: state.path,
      expectedCurrentContentSha256: state.currentContentSha256,
    }))
    .sort((left, right) => left.path.localeCompare(right.path))
  const reviewedConflictAuthority: CodevalancheWorkspaceSnapshotConflictAuthority = {
    kind: "reviewed_snapshot_conflicts",
    workspaceId: workspace.id,
    snapshotId: snapshot.id,
    snapshotDetailSha256: verifiedSnapshot.detailSha256,
    conflicts,
  }
  if (conflicts.length > 0 && !input.reviewedConflictAuthority) {
    throw new CodevalancheWorkspaceSnapshotRestoreRefusalError(
      "snapshot_restore_conflicts_unreviewed",
      reviewedConflictAuthority,
    )
  }
  if (
    input.reviewedConflictAuthority &&
    !snapshotConflictAuthoritiesMatch(
      input.reviewedConflictAuthority,
      reviewedConflictAuthority,
    )
  ) {
    throw new CodevalancheWorkspaceSnapshotRestoreRefusalError(
      "snapshot_restore_conflict_authority_stale",
      reviewedConflictAuthority,
    )
  }
  const currentStateByPath = new Map(
    currentStates.map((state) => [state.path, state.currentContentSha256]),
  )

  // Astra F5 (audit 25 Sep): a file the snapshot records as ABSENT that is
  // already absent on disk is already restored. Handing it to the mutation as a
  // delete made the whole restore fail ("Workspace file does not exist") before
  // any no-op could be skipped, so a mixed snapshot could never bring its other
  // files back. Every other file still carries its reviewed preimage.
  const absentHash = hashNullableWorkspaceContent(null)
  const filesToRestore = snapshot.files.filter((file) => !(
    file.content === null && currentStateByPath.get(file.path) === absentHash
  ))
  if (filesToRestore.length === 0) {
    return {
      result: {
        workspace,
        snapshot,
        fileChanges: [],
        createdAt: new Date().toISOString(),
        recoveryReport: buildCodevalancheRecoveryReport({
          operation: "snapshot-restore",
          completedIntendedScope: true,
          surfaces: {
            filesystem: { state: "verified", evidenceRef: `snapshot:${snapshot.id}:already-restored` },
          },
        }),
      },
      preimageReceipt: { files: [], mutationReceipt: null },
    }
  }
  const mutation = await applyCodevalancheWorkspaceMutation({
    workspaceId: workspace.id,
    files: filesToRestore.map((file) => ({
      relativePath: file.path,
      content: file.content,
      expectedPreviousContentSha256: currentStateByPath.get(file.path)!,
    })),
    maxEdits: input.maxEdits,
    source: "snapshot_restore",
    actor: "user",
    summary: `Restored captured files from snapshot ${snapshot.id}.`,
    conformancePolicy: snapshotRestoreMutationPolicy(snapshot.id),
  })

  return {
    result: {
      workspace: mutation.workspace,
      snapshot,
      fileChanges: mutation.fileChanges,
      createdAt: mutation.createdAt,
      recoveryReport: buildReportFromMutationReceipt({ operation: "snapshot-restore", receipt: mutation.mutationReceipt, commitSha: mutation.workspace.latestCommitSha }),
    },
    preimageReceipt: mutation.preimageReceipt,
  }
}

function hashNullableWorkspaceContent(content: string | null) {
  return content === null
    ? "absent" as const
    : createHash("sha256").update(content, "utf8").digest("hex")
}

function snapshotConflictAuthoritiesMatch(
  actual: CodevalancheWorkspaceSnapshotConflictAuthority,
  expected: CodevalancheWorkspaceSnapshotConflictAuthority,
) {
  return actual.kind === expected.kind &&
    actual.workspaceId === expected.workspaceId &&
    actual.snapshotId === expected.snapshotId &&
    actual.snapshotDetailSha256 === expected.snapshotDetailSha256 &&
    JSON.stringify(actual.conflicts) === JSON.stringify(expected.conflicts)
}

function assertWorkspaceMutationPathsDoNotOverlap(relativePaths: readonly string[]) {
  const originalByComparable = new Map(relativePaths.map((relativePath) => [
    relativePath.replace(/\\/gu, "/").toLocaleLowerCase("en-US"), relativePath,
  ]))
  for (const [comparable, relativePath] of originalByComparable) {
    const components = comparable.split("/")
    for (let length = 1; length < components.length; length += 1) {
      const ancestor = components.slice(0, length).join("/")
      const ancestorOriginal = originalByComparable.get(ancestor)
      if (ancestorOriginal !== undefined) {
        throw new Error(`Workspace mutation paths overlap: ${ancestorOriginal} is an ancestor of ${relativePath}.`)
      }
    }
  }
}

function assertCodevalancheWorkspaceInternalSeedWritablePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  if (normalized.startsWith("schemas/")) {
    return normalized
  }
  return assertCodevalancheWorkspaceBootstrapWritablePath(normalized)
}
