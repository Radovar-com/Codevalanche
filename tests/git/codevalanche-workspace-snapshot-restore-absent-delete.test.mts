// FIRST: the workspace path resolves a tenant through the identity adapter.
import "../_helpers/declareTestRuntime.mts"
/**
 * Astra F5 (audit 25 Sep): A SNAPSHOT THAT RECORDS A DELETED FILE STILL
 * RESTORES THE OTHER FILES WHEN THAT FILE IS ALREADY GONE.
 *
 * Restore handed the mutation every file of the snapshot, including a file the
 * snapshot records as absent (content null). When that file was already absent
 * on disk, the locked mutation refused the whole restore ("Workspace file does
 * not exist") before any no-op could be skipped, so a mixed snapshot could
 * never bring its other files back. An absent file that is already absent is
 * already restored; the rest proceeds.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { recordWorkspaceSnapshot, readWorkspaceSnapshotIndex } from "../../lib/codevalanche/workspace/workspaceSnapshots.ts"
import { withWorkspaceAtomicWriteTestObserver } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import {
  createCodevalancheWorkspace,
  readCodevalancheWorkspaceFile,
  restoreCodevalancheWorkspaceSnapshot,
  writeCodevalancheWorkspaceFile,
} from "../../lib/codevalanche/workspace/workspaceStore.ts"

function snapshotFile(relativePath: string, content: string | null) {
  const lineCount = content === null ? 0 : content.split("\n").length - 1
  return {
    path: relativePath,
    changeType: content === null ? ("deleted" as const) : ("created" as const),
    previousLineCount: 0,
    nextLineCount: lineCount,
    lineDelta: lineCount,
    content,
  }
}

test("restoring a mixed snapshot whose deleted file is already absent restores the other files", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-snapshot-absent-delete-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  try {
    const workspace = await createCodevalancheWorkspace({ name: "Restore", templateId: "general_code_project" })
    await writeCodevalancheWorkspaceFile({ workspaceId: workspace.id, relativePath: "src/kept.ts", content: "export const kept = 'changed later'\n" })
    const snapshot = await recordWorkspaceSnapshot({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      source: "file_save",
      actor: "user",
      summary: "Mixed snapshot: one file restored, one file recorded as deleted.",
      files: [snapshotFile("src/kept.ts", "export const kept = 'original'\n"), snapshotFile("src/gone.ts", null)],
    })

    const restored = await restoreCodevalancheWorkspaceSnapshot({
      workspaceId: workspace.id,
      snapshotId: snapshot.id,
      reviewedConflictAuthority: undefined as never,
    }).catch((error: unknown) => error)

    // The only difference against disk is src/kept.ts (src/gone.ts is absent on
    // both sides), so the restore needs the reviewed-conflicts authority first.
    const authority = (restored as { reviewedConflictAuthority?: unknown }).reviewedConflictAuthority
    const outcome = authority
      ? await restoreCodevalancheWorkspaceSnapshot({ workspaceId: workspace.id, snapshotId: snapshot.id, reviewedConflictAuthority: authority as never })
      : restored
    assert.ok(!(outcome instanceof Error), `restore refused: ${outcome instanceof Error ? outcome.message : ""}`)
    assert.equal(await readCodevalancheWorkspaceFile(workspace.id, "src/kept.ts"), "export const kept = 'original'\n")
    await assert.rejects(fs.access(path.join(workspace.rootDir, "src", "gone.ts")), "the deleted file stays absent")
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("restoring a deletion-only snapshot already satisfied on disk succeeds without writes", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-snapshot-deletion-only-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  try {
    const workspace = await createCodevalancheWorkspace({ name: "Already restored", templateId: "general_code_project" })
    const snapshot = await recordWorkspaceSnapshot({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      source: "file_save",
      actor: "user",
      summary: "File was deleted.",
      files: [snapshotFile("src/gone.ts", null)],
    })
    const before = await readWorkspaceSnapshotIndex({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir })
    let writes = 0
    const result = await withWorkspaceAtomicWriteTestObserver(
      () => { writes += 1 },
      () => restoreCodevalancheWorkspaceSnapshot({ workspaceId: workspace.id, snapshotId: snapshot.id }),
    )
    const after = await readWorkspaceSnapshotIndex({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir })
    assert.equal(result.snapshot.id, snapshot.id)
    assert.deepEqual(result.fileChanges, [])
    assert.equal(result.recoveryReport.result, "full")
    assert.equal(writes, 0)
    assert.equal(after.snapshots.length, before.snapshots.length)
    await assert.rejects(fs.access(path.join(workspace.rootDir, "src", "gone.ts")))
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
