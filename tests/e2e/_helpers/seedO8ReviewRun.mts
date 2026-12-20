// O8 diff-review journey fixture: records one completed agent-loop run
// through the product's own durable ledger writer so Studio's reload
// rehydration (conversation projection + agent loop history + latest review
// compare) is exercised for real. No provider is contacted and no product
// code path is bypassed; the run is declared as a seeded fixture in the
// evidence. getCodevalancheWorkspace runs first so the external-root -> internal
// sidecar metadata mapping is registered exactly as in the server process.
//
// IT ALSO CAPTURES THE RUN'S PRE-IMAGE SNAPSHOT, AND THAT IS THE POINT.
//
// `recordWorkspaceAgentLoopRun` writes a ledger entry and — for a run WITH
// changed paths — nothing else: the snapshots of a real run come from the
// writes the run itself performed. Studio only shows reviewable hunks under a
// run when the compare's BASE snapshot carries that run's id
// (`workspaceStudioFiles.ts` reads `snapshot.turnId` into `latestReviewRunId`;
// `codevalancheStudioChatPanelModel.ts` requires `relatedRunId ===
// latestReviewRunId`), and an ordinary Files PUT binds its snapshot to a run
// only through a verified selective-apply receipt
// (`files/route.ts`: `activityTurnId: verifiedReceipt.runId`). So a fixture
// that seeds the ledger AFTER plain PUTs leaves nothing in the store bound to
// its run, and the review card renders no diffs — which is exactly how this
// journey went red.
//
// The fix belongs here, not in the PUT door: this records the run's own
// pre-image snapshot through the product's snapshot writer with `turnId =
// runId`, the same way `workspaceSearchReplaceService` records its undo
// snapshot for a run. Call it BETWEEN the write that establishes the baseline
// and the write that changes the bytes, so the run-bound snapshot is the one
// `buildWorkspaceLatestReviewCompare` picks as base.
//
// Usage:
//   node tests/e2e/_helpers/seedO8ReviewRun.mts <workspaceId> <conversationId> <runId> <changed-paths> [baseline-paths]
//
// `baseline-paths` defaults to `changed-paths`; pass it explicitly when the run
// ADDS a file, because the pre-image cannot contain bytes that did not exist
// yet (a snapshot must carry at least one file).
import { recordWorkspaceAgentLoopRun } from "../../../lib/codevalanche/workspace/workspaceAgentLoopHistory.ts"
import { readCodevalancheWorkspaceEditorFile } from "../../_helpers/workspaceEditorFileReaderTwin.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { readWorkspaceSnapshotIndex, recordWorkspaceSnapshot } from "../../../lib/codevalanche/workspace/workspaceSnapshots.ts"
import { getCodevalancheWorkspace } from "../../../lib/codevalanche/workspace/workspaceStore.ts"
import {
  getLocalCodevalancheWorkspaceTenantContext,
  runWithCodevalancheWorkspaceTenantContext,
} from "../../../lib/codevalanche/workspace/workspaceTenantContext.ts"

const [workspaceId, conversationId, runId, pathsCsv, baselinePathsCsv] = process.argv.slice(2)
if (!workspaceId || !conversationId || !runId || !pathsCsv) {
  console.error("usage: seedO8ReviewRun.mts <workspaceId> <conversationId> <runId> <paths> [baseline-paths]")
  process.exit(2)
}

await runWithCodevalancheWorkspaceTenantContext(
  getLocalCodevalancheWorkspaceTenantContext(),
  async () => {
    const workspace = await getCodevalancheWorkspace(workspaceId)
    const changedPaths = pathsCsv.split(",").filter(Boolean)
    const baselinePaths = (baselinePathsCsv ?? pathsCsv).split(",").filter(Boolean)
    const now = new Date()
    const startedAt = new Date(now.getTime() - 5_000).toISOString()
    const completedAt = now.toISOString()

    // The run's pre-image, read through the editor reader's test twin.
    const baselineFiles = []
    for (const relativePath of baselinePaths) {
      const read = await readCodevalancheWorkspaceEditorFile(workspace.id, relativePath)
      if (read?.state !== "present" || read.kind !== "text") {
        throw new Error(`seed_baseline_unreadable:${relativePath}`)
      }
      const lineCount = read.content === "" ? 0 : read.content.split("\n").length
      baselineFiles.push({
        path: relativePath,
        changeType: "updated" as const,
        previousLineCount: lineCount,
        nextLineCount: lineCount,
        lineDelta: 0,
        content: read.content,
      })
    }

    const baselineSnapshot = await recordWorkspaceSnapshot({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      source: "file_operation",
      actor: "user",
      summary: `Captured file state before agent loop run ${runId}.`,
      files: baselineFiles,
      turnId: runId,
      createdAt: startedAt,
    })

    // The binding is VERIFIED, not assumed: an unbound snapshot is precisely
    // the failure this fixture exists to prevent, and it is silent in the UI
    // (the review card simply renders nothing).
    const index = await readWorkspaceSnapshotIndex({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })
    const recorded = index.snapshots.find((snapshot) => snapshot.id === baselineSnapshot.id)
    if (!recorded) throw new Error(`seed_baseline_snapshot_absent:${baselineSnapshot.id}`)
    if (recorded.turnId !== runId) {
      throw new Error(`seed_baseline_snapshot_unbound:${recorded.turnId ?? "null"}`)
    }

    await recordWorkspaceAgentLoopRun({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      run: {
        id: runId,
        workspaceId: workspace.id,
        conversationId,
        prompt: "O8 diff review workbench journey fixture",
        summary: `Changed ${changedPaths.join(", ")} for review.`,
        status: "completed",
        modelId: "fixture:o8-review-seed",
        fallbackUsed: false,
        changedPaths,
        steps: [],
        promptContext: {},
        readiness: {
          overallStatus: "warn",
          readyForDeveloperReview: false,
          readyForZipHandoff: false,
          blockingCount: 0,
          warningCount: 1,
        },
        startedAt,
        completedAt,
        durationMs: 5_000,
      } as never,
    })

    const metadataDir = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.rootDir, ".creator")
    console.log(`seeded run ${runId} with ${changedPaths.length} changed paths`)
    console.log(`baselineSnapshot=${baselineSnapshot.id}`)
    console.log(`metadataDir=${metadataDir}`)
  },
)
