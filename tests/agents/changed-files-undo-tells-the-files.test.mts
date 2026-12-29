import assert from "node:assert/strict"
import test from "node:test"

import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import { translateCodevalancheStudio as studioT } from "../../lib/localization/codevalancheStudioLocalization.ts"

type Answer = { ok: boolean; status: number; failure?: string; body: unknown }

const plan = { mode: "operation", operationRunId: "external_turn-a", operationRevision: "c".repeat(64), affectedPaths: ["a.txt"] }
const card = { workspaceId: "w", conversationId: "c", runId: "turn-a", paths: ["a.txt"] }
const result = (completedIntendedScope: boolean) => ({
  fileChanges: [{ path: "a.txt", changeType: "updated", previousLineCount: 1, nextLineCount: 1, lineDelta: 0 }],
  recoveryReport: {
    version: 1, operation: "operation-undo", result: completedIntendedScope ? "full" : "failed", completedIntendedScope,
    surfaces: ["filesystem", "git", "run-events", "conversation-projection", "sandbox", "browser", "database", "external-services", "memory"]
      .map(surface => surface === "filesystem" ? { surface, state: completedIntendedScope ? "verified" : "unverified", evidenceRef: "receipt:test" }
        : { surface, state: "not-covered" }),
  },
})
const accepted = (body: object): Answer => ({ ok: true, status: 200, body: { ok: true, ...body } })
const refused = (status: number, body: object): Answer => ({ ok: false, failure: "http", status, body: { ok: false, ...body } })

/** Presses Undo on the card; the project answers its plan, then `answers` in turn. */
async function press(input: { plan?: object; answers?: Answer[]; again?: boolean }) {
  const seen = { posts: [] as object[], toasts: [] as Array<{ kind: string; message: string; reapply: boolean }>, refreshes: 0, errors: [] as unknown[] }
  const answers = [...(input.answers ?? [])]
  let action: (() => void) | undefined
  const host = createHookHost()
  const { useAgentChatRunningReview } = loadWholeModule("app/studio/_components/containers/useAgentChatRunningReview.ts", {
    react: host.react,
    "@/app/_components/studioFeedbackToast": {
      showStudioFeedbackToast(toast: { kind: string; message: string; action?: { onClick: () => void } }) {
        seen.toasts.push({ kind: toast.kind, message: toast.message, reapply: Boolean(toast.action) })
        action = toast.action?.onClick
      },
    },
    "@/lib/client-runtime/studioRequest.ts": {
      async studioRequest(_url: string, init: { json?: object }) {
        if (!init.json) return accepted({ plan: input.plan ?? { ...plan, inverseOperationCount: 1, operationKinds: ["Edit"], createdAt: "2026-01-01T00:00:00Z" } })
        seen.posts.push(init.json)
        return answers.shift()
      },
    },
    "@/lib/desktop/notifications/observeStateWithQuietFallback": {},
    "@/lib/ai/abort.ts": {},
    "../codevalancheStudioComposerFollowUpNoticeModel.ts": { localizeCodevalancheStudioComposerQueueNotice: (text: string) => text },
  }) as { useAgentChatRunningReview: (input: object) => { handleUndoChangedFiles: (card: object) => Promise<void> } }
  const hook = host.render(() => useAgentChatRunningReview({
    workspaceId: "w", baselineSnapshotId: "another-turn", isRunningAgent: false, pendingPromptId: null,
    latestReviewCompare: null, selectedPath: null,
    setError: (error: unknown) => seen.errors.push(error),
    refresh: () => { seen.refreshes++ },
  }))
  await hook.handleUndoChangedFiles(card)
  if (input.again) {
    action?.()
    await new Promise((resolve) => setImmediate(resolve))
  }
  host.dispose()
  return seen
}

test("an Undo that restored every file says so, reads them again and offers the way back", async () => {
  const seen = await press({ answers: [accepted({ selection: { workspaceId: "w", ...plan }, result: result(true), redoSnapshotId: "redo" })] })
  assert.deepEqual(seen.toasts, [{ kind: "success", message: studioT("studio.undo.changesReverted"), reapply: true }])
  assert.equal(seen.refreshes, 1)
})

test("files restored before a later step failed are not reported as an Undo that did not happen", async () => {
  for (const status of [409, 500]) {
    const seen = await press({ answers: [refused(status, {
      error: "the history could not be written", selection: { workspaceId: "w", ...plan }, result: result(true), redoSnapshotId: "redo",
    })] })
    assert.deepEqual(seen.toasts, [{ kind: "success", message: studioT("studio.undo.changesReverted"), reapply: true }], String(status))
    assert.equal(seen.refreshes, 1)
    assert.equal(seen.errors.at(-1), null)
  }
})

test("a file that does not read back as it was is never reported as reverted", async () => {
  for (const answer of [accepted, (body: object) => refused(500, body)]) {
    const seen = await press({ answers: [answer({ selection: { workspaceId: "w", ...plan }, result: result(false), redoSnapshotId: "redo" })] })
    assert.deepEqual(seen.toasts, [{ kind: "error", message: studioT("studio.undo.unconfirmed"), reapply: true }])
    assert.equal(seen.errors.at(-1), studioT("studio.undo.unconfirmed"))
    assert.equal(seen.refreshes, 1)
  }
})

test("a partial Undo that did change files keeps its way back", async () => {
  // Files recorded by an older version without proof of creation are kept; the others are restored and read back.
  const report = result(false)
  report.recoveryReport.result = "partial"
  report.recoveryReport.surfaces[0]!.state = "verified"
  report.recoveryReport.surfaces[1] = { surface: "git", state: "unverified" }
  const body = { selection: { workspaceId: "w", ...plan }, result: report, redoSnapshotId: "redo" }
  for (const answer of [accepted(body), refused(500, body)]) {
    const seen = await press({ answers: [answer] })
    assert.deepEqual(seen.toasts, [{ kind: "error", message: studioT("studio.undo.unconfirmed"), reapply: true }])
    assert.equal(seen.refreshes, 1)
  }
})

test("an Undo that claims to be complete with files not verified is refused", async () => {
  const report = result(true)
  report.recoveryReport.surfaces[0]!.state = "unverified"
  const seen = await press({ answers: [accepted({ selection: { workspaceId: "w", ...plan }, result: report, redoSnapshotId: "redo" })] })
  assert.equal(seen.toasts.length, 1)
  assert.equal(seen.toasts[0].kind, "error")
  assert.notEqual(seen.toasts[0].message, studioT("studio.undo.unconfirmed"))
  assert.equal(seen.toasts[0].reapply, false)
})

test("a reapply that did not bring every file back says so too", async () => {
  const seen = await press({ again: true, answers: [
    accepted({ selection: { workspaceId: "w", ...plan }, result: result(true), redoSnapshotId: "redo" }),
    accepted({ mode: "snapshot_restore", result: result(false) }),
  ] })
  assert.deepEqual(seen.posts[1], { restoreSnapshotId: "redo", reviewedConflictAuthority: undefined })
  assert.deepEqual(seen.toasts[1], { kind: "error", message: studioT("studio.undo.unconfirmed"), reapply: false })
})

test("a refusal before any write stays a refusal", async () => {
  const seen = await press({ answers: [refused(409, { error: "changed", plan: { mode: "refused" }, selection: { workspaceId: "w", ...plan } })] })
  assert.equal(seen.toasts.length, 1)
  assert.equal(seen.toasts[0].kind, "error")
  assert.notEqual(seen.toasts[0].message, studioT("studio.undo.unconfirmed"))
  assert.equal(seen.toasts[0].reapply, false)
})

test("a card without its own operation never restores the project's latest snapshot", async () => {
  for (const none of [
    { mode: "none", reason: "No typed AI operation with inverse file state was found for this turn." },
    { ...plan, mode: "refused", code: "operation_already_consumed", reason: "Undo refused because this operation group was already consumed." },
  ]) {
    const seen = await press({ plan: none })
    assert.deepEqual(seen.posts, [])
    assert.deepEqual(seen.toasts.map((toast) => toast.kind), ["error"])
  }
})
