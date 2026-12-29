import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

test("Shell preserves the registration order when delegating its two payload reads", () => {
  const file = "app/studio/_components/CodevalancheStudioShell.tsx"
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const shell = tree.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "CodevalancheStudioShell")
  assert.ok(shell?.body)
  const statements = shell.body.statements.map(statement => statement.getText(tree))
  const order = [
    "subscribeCodevalancheStudioWorkspaceFilesChanged(",
    "[initialSelected])",
    'window.addEventListener("online", reconnect)',
    "const serverSelected = useMemo(",
    "useStudioConversationResourceOwner(",
    "useStudioWorkspaceFilesRead(",
    "useStudioWorkspacePanelsRead(",
    "useCodevalancheLocalization()",
  ].map(marker => {
    const matches = statements.flatMap((statement, index) => statement.includes(marker) ? [index] : [])
    assert.equal(matches.length, 1, marker)
    return matches[0]
  })
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
})

const date = "2026-01-02T03:04:05.000Z"
const review = {
  workspaceId: "ws", createdAt: date, base: { type: "snapshot", snapshotId: "s", label: "Snapshot" },
  target: { type: "current", snapshotId: null, label: "Current" },
  summary: { addedFileCount: 0, removedFileCount: 0, modifiedFileCount: 1, unchangedFileCount: 1, changedFileCount: 1 },
  files: [{ path: "a", status: "modified", beforeLineCount: 1, afterLineCount: 2, lineDelta: 1, previewLines: [] }],
}

async function readFiles(reports: Record<string, unknown>) {
  const host = createHookHost()
  const { useStudioWorkspaceFilesRead } = loadWholeModule("app/studio/_components/useStudioWorkspaceResourceReads.ts", { react: host.react })
  const url = "/api/codevalanche/workspaces/ws/studio-files"
  let error: { key: string } | null = null
  const resolved = await new Promise<any>(resolve => {
    host.render(() => useStudioWorkspaceFilesRead({
      filesRequest: { identity: "one", url }, resolvedFiles: null, filesRetryAfterFailureRef: { current: null },
      setResolvedFiles: (next: any) => setImmediate(resolve, typeof next === "function" ? next(null) : next),
      setError: (next: any) => { error = typeof next === "function" ? next(error) : next },
      getFetch: () => async () => Response.json({ ok: true, details: {
        tree: [{ path: "a", name: "a", kind: "file", size: 3 }], selectedPath: "a", selectedFileContent: "text",
        selectedFileUnsupported: null, ...reports,
      } }),
    }))
  })
  return { details: resolved.details, error: (error as { key: string } | null)?.key ?? null }
}

test("a saved report that cannot be read leaves the project files on screen and says so", async () => {
  const whole = await readFiles({ latestReviewCompare: review, latestReviewRunId: "run" })
  assert.equal(whole.details.latestReviewCompare.workspaceId, "ws")
  assert.equal(whole.details.latestReviewRunId, "run")
  assert.equal(whole.error, null)

  const damaged = await readFiles({ latestReviewCompare: { ...review, files: [null] }, latestReviewRunId: "run" })
  assert.equal(damaged.details.tree.length, 1)
  assert.equal(damaged.details.selectedFileContent, "text")
  assert.equal(damaged.details.latestReviewCompare, null)
  assert.equal(damaged.error, "studio.runCard.changes.inspectUnavailable")

  // A review saved without its run, and a brief that cannot be read, hide neither the files nor the review.
  const partly = await readFiles({ latestReviewCompare: review, latestReviewRunId: "", intakeReport: { workspaceId: "ws" } })
  assert.equal(partly.details.latestReviewCompare.workspaceId, "ws")
  assert.equal(partly.details.latestReviewRunId, null)
  assert.equal(partly.details.intakeReport, null)
  assert.equal(partly.error, null)
})

test("recent activity that cannot be read whole keeps the count of blocked steps and says it is unavailable", async () => {
  await loadCodevalancheLocaleBundle("en")
  const { readStudioPanelStatus } = loadWholeModule("app/studio/_components/studioWorkspaceResourceReplies.ts")
  const { buildCodevalancheActivityStatusItems } = loadWholeModule("app/studio/_components/codevalancheStudioActivityHelpers.ts")
  const attention = (activityLedgerReport: unknown) => {
    const panels = readStudioPanelStatus({ ok: true, panels: {
      latestWorkspaceSnapshotId: "s", activityLedgerReport,
      workspaceDurability: { journalStatus: "clear", interruptedMutation: false, runId: null, fileCount: 0, files: [] },
    } }, "/api/codevalanche/workspaces/ws/studio-panels")
    return buildCodevalancheActivityStatusItems({ conversationSummaries: [], conversationTransientStates: {}, ...panels })
      .attentionItems.map((item: { label: string; detail: string }) => [item.label, item.detail])
  }
  assert.deepEqual(attention(null), [])
  assert.deepEqual(attention({ workspaceId: "ws", entries: [null], summary: { blockedCount: 2, warningCount: 0 } }),
    [["2 blocked steps", "Recent activity"], ["Recent activity", "Unavailable"]])
  assert.deepEqual(attention({ workspaceId: "ws", entries: [null] }), [["Recent activity", "Unavailable"]])
})
