// FIRST, and it must stay first: these cases drive the real workspace path, which
// resolves a tenant through the identity adapter. `node --test` sets no NODE_ENV,
// and an unset NODE_ENV is no longer a fence (PLB-2), so without this the adapter
// refuses with "tenant context is missing outside the request boundary".
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { recordWorkspaceSnapshot } from "../../lib/codevalanche/workspace/workspaceSnapshots.ts"
import {
  createCodevalancheWorkspace,
  readCodevalancheWorkspaceFile,
  restoreCodevalancheWorkspaceSnapshot,
  writeCodevalancheWorkspaceFile,
} from "../../lib/codevalanche/workspace/workspaceStore.ts"

test("snapshot restore accepts aesthetic warnings but rejects invalid UI imports", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-snapshot-conformance-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Snapshot Restore Conformance",
      templateId: "general_code_project",
    })

    await writeCodevalancheWorkspaceFile({
      workspaceId: workspace.id,
      relativePath: "app/page.tsx",
      content: "export default function Page() { return <main>Safe current state</main> }\n",
      recordActivity: false,
    })

    const aestheticSnapshot = await recordWorkspaceSnapshot({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      source: "file_save",
      actor: "user",
      summary: "Captured freeform aesthetic fixture for restore warnings.",
      files: [{
        path: "app/bad/page.tsx",
        changeType: "created",
        previousLineCount: 0,
        nextLineCount: 4,
        lineDelta: 4,
        content: [
          "export default function BadPage() {",
          "  return <main><button style={{ color: '#fff' }}>Unsafe</button></main>",
          "}",
          "",
        ].join("\n"),
      }],
    })

    await restoreReviewedSnapshot({
      workspaceId: workspace.id,
      snapshotId: aestheticSnapshot.id,
    })
    assert.match(
      await readCodevalancheWorkspaceFile(workspace.id, "app/bad/page.tsx"),
      /<button style=\{\{ color: '#fff' \}\}>Unsafe<\/button>/,
    )

    const invalidImportSnapshot = await recordWorkspaceSnapshot({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      source: "file_save",
      actor: "user",
      summary: "Captured invalid UI import fixture for restore gate.",
      files: [{
        path: "app/invalid-import/page.tsx",
        changeType: "created",
        previousLineCount: 0,
        nextLineCount: 6,
        lineDelta: 6,
        content: [
          'import { GhostControl } from "@/components/ui"',
          "",
          "export default function InvalidImportPage() {",
          "  return <main><GhostControl /></main>",
          "}",
          "",
        ].join("\n"),
      }],
    })

    const invalidImportAuthority = await inspectSnapshotRestoreConflicts({
      workspaceId: workspace.id,
      snapshotId: invalidImportSnapshot.id,
    })
    await assert.rejects(
      () => restoreCodevalancheWorkspaceSnapshot({
        workspaceId: workspace.id,
        snapshotId: invalidImportSnapshot.id,
        reviewedConflictAuthority: invalidImportAuthority,
      }),
      /Conformance hard gate blocked snapshot restore.*Local import cannot be resolved/i,
    )

    await assert.rejects(
      () => readCodevalancheWorkspaceFile(workspace.id, "app/invalid-import/page.tsx"),
      /ENOENT|not found/i,
    )
    const currentPage = await readCodevalancheWorkspaceFile(workspace.id, "app/page.tsx")
    assert.match(currentPage, /Safe current state/)
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

async function restoreReviewedSnapshot(
  input: Parameters<typeof restoreCodevalancheWorkspaceSnapshot>[0],
) {
  const reviewedConflictAuthority = await inspectSnapshotRestoreConflicts(input)
  return restoreCodevalancheWorkspaceSnapshot({
    ...input,
    reviewedConflictAuthority,
  })
}

async function inspectSnapshotRestoreConflicts(
  input: Parameters<typeof restoreCodevalancheWorkspaceSnapshot>[0],
) {
  let refusal: unknown
  try {
    await restoreCodevalancheWorkspaceSnapshot(input)
  } catch (error) {
    refusal = error
  }
  assert.equal(
    (refusal as Error & { code?: string })?.code,
    "snapshot_restore_conflicts_unreviewed",
  )
  const authority = (
    refusal as Error & {
      reviewedConflictAuthority?: Parameters<
        typeof restoreCodevalancheWorkspaceSnapshot
      >[0]["reviewedConflictAuthority"]
    }
  ).reviewedConflictAuthority
  assert.ok(authority)
  return authority
}
