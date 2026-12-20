import assert from "node:assert/strict"
import test from "node:test"

import { createCodevalancheSessionAutosaveCoordinator } from "../lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"
import type { CodevalancheSessionSnapshot } from "../lib/codevalanche/recovery/sessionSnapshotContract.ts"

function content(body: string) {
  return {
    project: null,
    conversationId: "conversation-a",
    draft: {
      draftId: "draft-a",
      body,
      updatedAt: "2026-10-24T08:00:00.000Z",
      modelId: "model-a",
      mode: "chat",
      attachmentIds: [],
      references: [],
    },
    run: null,
  }
}

function remoteCoordinator() {
  let nowMs = Date.parse("2026-10-24T08:00:00.000Z")
  const transmitted: CodevalancheSessionSnapshot[] = []
  // The production hook's facade hands a snapshot to transmit(), then applies
  // the HTTP outcome through reconcile(). Only this remote boundary is fake.
  const coordinator = createCodevalancheSessionAutosaveCoordinator({
    writerId: "window-a",
    nowMs: () => nowMs,
    store: {
      save(snapshot) {
        transmitted.push(snapshot)
        return { state: "saved", revision: snapshot.revision, savedAt: snapshot.savedAt }
      },
      load: () => ({ state: "empty" }),
      clear: () => {},
      paths: { directory: "", current: "", previous: "", lock: "" },
    },
  })
  function transmit(body: string) {
    nowMs += 1_000
    coordinator.markDirty(content(body))
    assert.equal(coordinator.flush().state, "saved")
    return transmitted.at(-1)!
  }
  return { coordinator, transmitted, transmit }
}

test("an older remote success cannot hide the failed newer draft", () => {
  const { coordinator, transmitted, transmit } = remoteCoordinator()
  const older = transmit("first draft")
  const newer = transmit("latest unsaved draft")
  assert.equal(newer.revision, 2)

  coordinator.reconcile({ state: "failed", reason: "disk_unavailable" })
  const failed = coordinator.status()
  assert.equal(failed.state, "save_failed")
  assert.equal(failed.hasUnsavedWork, true)

  // The first PUT's response arrives after the second PUT has failed.
  const afterLateSuccess = coordinator.reconcile({
    state: "saved", revision: older.revision, savedAt: older.savedAt,
  })
  assert.equal(afterLateSuccess.state, "save_failed", "the newer draft still did not reach the disk")
  assert.equal(afterLateSuccess.lastError, "disk_unavailable")
  assert.equal(afterLateSuccess.revision, 2, "an old ACK must not rewind the next write's counter")
  assert.equal(afterLateSuccess.hasUnsavedWork, true)

  assert.equal(coordinator.flush().state, "saved")
  assert.equal(transmitted.at(-1)?.revision, 3)
  assert.equal(transmitted.at(-1)?.draft?.body, "latest unsaved draft")
})

test("an older remote success cannot rewind a newer acknowledged revision or time", () => {
  const { coordinator, transmit } = remoteCoordinator()
  const older = transmit("first draft")
  const newer = transmit("second draft")
  coordinator.reconcile({ state: "saved", revision: newer.revision, savedAt: newer.savedAt })

  const afterLateSuccess = coordinator.reconcile({
    state: "saved", revision: older.revision, savedAt: older.savedAt,
  })
  assert.equal(afterLateSuccess.revision, 2)
  assert.equal(afterLateSuccess.lastSavedAt, "2026-10-24T08:00:02.000Z")
  assert.equal(afterLateSuccess.state, "saved")
  assert.equal(afterLateSuccess.hasUnsavedWork, false)
})

test("in-order acknowledgements still settle successful saves and a failed draft retry", () => {
  const { coordinator, transmit } = remoteCoordinator()
  const first = transmit("first draft")
  const acknowledged = coordinator.reconcile({ state: "saved", revision: first.revision, savedAt: first.savedAt })
  assert.equal(acknowledged.state, "saved")
  assert.equal(acknowledged.lastSavedAt, "2026-10-24T08:00:01.000Z")

  transmit("retry this draft")
  coordinator.reconcile({ state: "failed", reason: "disk_unavailable" })
  const retried = transmit("retry this draft")
  const settled = coordinator.reconcile({ state: "saved", revision: retried.revision, savedAt: retried.savedAt })
  assert.equal(settled.state, "saved")
  assert.equal(settled.revision, 3)
  assert.equal(settled.lastError, null)
  assert.equal(settled.hasUnsavedWork, false)
})
