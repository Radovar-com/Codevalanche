/**
 * The autosave coordinator: the thing between "the user typed" and "bytes are
 * on disk". It owns the revision counter, the coalescing window, and the four
 * states the surface renders -- saving, saved, failed, conflict.
 *
 * The states are the product. A composer that shows "Saved" while the write
 * failed is worse than one that shows nothing, so every transition here is
 * pinned against the outcome the store actually returned.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheSessionSnapshot,
  type CodevalancheSessionSnapshot,
} from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import {
  createCodevalancheSessionSnapshotStore,
  type CodevalancheSessionSnapshotStore,
} from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"
import {
  CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS,
  createCodevalancheSessionAutosaveCoordinator,
} from "../../lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-recovery-${label}-`))
}

function content(body: string) {
  return {
    project: { workspaceId: "ws_1", workspaceRoot: "/tmp/p", label: "P" },
    conversationId: "conv_1",
    draft: {
      draftId: "ccd_1",
      body,
      updatedAt: "2026-08-24T10:00:00.000Z",
      modelId: "m",
      mode: "chat",
      attachmentIds: [],
      references: [],
    },
    run: null,
  }
}

function fixedClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs
  return {
    nowMs: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms
    },
  }
}

function coordinatorOver(store: CodevalancheSessionSnapshotStore, clock = fixedClock(), writerId = "window-a") {
  return {
    clock,
    coordinator: createCodevalancheSessionAutosaveCoordinator({ store, writerId, nowMs: clock.nowMs }),
  }
}

// --------------------------------------------------------------------------
// States
// --------------------------------------------------------------------------

test("a fresh coordinator is idle with no last-saved time to show", () => {
  const { coordinator } = coordinatorOver(createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("idle") }))
  assert.equal(coordinator.status().state, "idle")
  assert.equal(coordinator.status().lastSavedAt, null)
})

test("marking content dirty does not itself write; flushing does", () => {
  const rootDir = tempRoot("dirty")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  const { coordinator } = coordinatorOver(store)

  coordinator.markDirty(content("hello"))
  assert.equal(coordinator.status().state, "dirty")
  assert.equal(store.load().state, "empty")

  const result = coordinator.flush()
  assert.equal(result.state, "saved")
  assert.equal(coordinator.status().state, "saved")
  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.draft?.body, "hello")
})

test("the last-saved time reported to the user is the time the write succeeded", () => {
  const clock = fixedClock(Date.UTC(2026, 7, 24, 10, 0, 0))
  const { coordinator } = coordinatorOver(
    createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("saved-at") }),
    clock,
  )
  coordinator.markDirty(content("hello"))
  coordinator.flush()
  assert.equal(coordinator.status().lastSavedAt, "2026-08-24T10:00:00.000Z")

  clock.advance(65_000)
  coordinator.markDirty(content("hello again"))
  coordinator.flush()
  assert.equal(coordinator.status().lastSavedAt, "2026-08-24T10:01:05.000Z")
})

test("a failed write reports failed and keeps the last successful save time honest", () => {
  const rootDir = tempRoot("fail")
  let failing = false
  const store = createCodevalancheSessionSnapshotStore({
    rootDir,
    writeJsonFileAtomic: (filePath, value) => {
      if (failing) throw new Error("EROFS: read-only file system")
      createCodevalancheSessionSnapshotStore({ rootDir: `${rootDir}` })
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8")
    },
  })
  const clock = fixedClock(Date.UTC(2026, 7, 24, 10, 0, 0))
  const { coordinator } = coordinatorOver(store, clock)

  coordinator.markDirty(content("first"))
  coordinator.flush()
  const goodSaveAt = coordinator.status().lastSavedAt

  failing = true
  clock.advance(30_000)
  coordinator.markDirty(content("second"))
  const failed = coordinator.flush()
  assert.equal(failed.state, "failed")
  assert.equal(coordinator.status().state, "save_failed")
  assert.match(coordinator.status().lastError ?? "", /EROFS/u)
  // It must not advertise the failed attempt as the moment work was saved.
  assert.equal(coordinator.status().lastSavedAt, goodSaveAt)
  // And the unsaved text is still held, so a later retry can still persist it.
  assert.equal(coordinator.status().hasUnsavedWork, true)
})

test("a retry after a failure saves the work that was still pending", () => {
  const rootDir = tempRoot("retry")
  let failing = true
  const store = createCodevalancheSessionSnapshotStore({
    rootDir,
    writeJsonFileAtomic: (filePath, value) => {
      if (failing) throw new Error("EBUSY")
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8")
    },
  })
  const { coordinator } = coordinatorOver(store)

  coordinator.markDirty(content("work that must not be lost"))
  assert.equal(coordinator.flush().state, "failed")

  failing = false
  assert.equal(coordinator.flush().state, "saved")
  assert.equal(coordinator.status().hasUnsavedWork, false)
  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.draft?.body, "work that must not be lost")
})

// --------------------------------------------------------------------------
// Revisions
// --------------------------------------------------------------------------

test("each successful save advances the revision by exactly one", () => {
  const store = createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("advance") })
  const { coordinator } = coordinatorOver(store)
  const revisions: number[] = []
  for (const body of ["a", "b", "c"]) {
    coordinator.markDirty(content(body))
    const result = coordinator.flush()
    assert.ok(result.state === "saved")
    revisions.push(result.revision)
  }
  assert.deepEqual(revisions, [1, 2, 3])
})

test("a failed save does not burn a revision", () => {
  const rootDir = tempRoot("no-burn")
  let failing = false
  const store = createCodevalancheSessionSnapshotStore({
    rootDir,
    writeJsonFileAtomic: (filePath, value) => {
      if (failing) throw new Error("EIO")
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8")
    },
  })
  const { coordinator } = coordinatorOver(store)
  coordinator.markDirty(content("a"))
  coordinator.flush()

  failing = true
  coordinator.markDirty(content("b"))
  coordinator.flush()

  failing = false
  coordinator.markDirty(content("c"))
  const result = coordinator.flush()
  assert.ok(result.state === "saved")
  assert.equal(result.revision, 2)
})

test("a relaunched coordinator adopts the revision that survived on disk", () => {
  const rootDir = tempRoot("adopt")
  const first = createCodevalancheSessionSnapshotStore({ rootDir })
  const a = coordinatorOver(first).coordinator
  for (const body of ["a", "b", "c"]) {
    a.markDirty(content(body))
    a.flush()
  }

  // A brand new process: same writer identity, counter starts from nothing.
  const relaunched = createCodevalancheSessionAutosaveCoordinator({
    store: createCodevalancheSessionSnapshotStore({ rootDir }),
    writerId: "window-a",
    nowMs: () => Date.now(),
  })
  relaunched.markDirty(content("d"))
  const result = relaunched.flush()
  assert.ok(result.state === "saved", `got ${result.state}`)
  assert.equal(result.revision, 4)
})

// --------------------------------------------------------------------------
// Conflict
// --------------------------------------------------------------------------

test("a record owned by another writer surfaces conflict and refuses to overwrite", () => {
  const rootDir = tempRoot("conflict")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(buildCodevalancheSessionSnapshot({
    revision: 3,
    savedAt: "2026-08-24T09:00:00.000Z",
    writerId: "window-other",
    ...content("text from the other window"),
  }) as CodevalancheSessionSnapshot)

  const { coordinator } = coordinatorOver(store)
  coordinator.markDirty(content("text from this window"))
  const result = coordinator.flush()
  assert.equal(result.state, "conflict")
  assert.equal(coordinator.status().state, "conflict")
  assert.equal(coordinator.status().conflictingWriterId, "window-other")
  assert.equal(coordinator.status().hasUnsavedWork, true)

  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.draft?.body, "text from the other window")
})

test("taking over a conflict is an explicit act that then saves cleanly", () => {
  const rootDir = tempRoot("takeover")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(buildCodevalancheSessionSnapshot({
    revision: 3,
    savedAt: "2026-08-24T09:00:00.000Z",
    writerId: "window-other",
    ...content("theirs"),
  }) as CodevalancheSessionSnapshot)

  const { coordinator } = coordinatorOver(store)
  coordinator.markDirty(content("mine"))
  assert.equal(coordinator.flush().state, "conflict")

  const takenOver = coordinator.takeOverConflict()
  assert.ok(takenOver.state === "saved", `got ${takenOver.state}`)
  assert.equal(takenOver.revision, 4)
  assert.equal(coordinator.status().state, "saved")
  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.draft?.body, "mine")
})

test("taking over when there is no conflict is refused rather than silently writing", () => {
  const { coordinator } = coordinatorOver(createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("no-conflict") }))
  coordinator.markDirty(content("mine"))
  const result = coordinator.takeOverConflict()
  assert.equal(result.state, "failed")
  assert.ok(result.state === "failed")
  assert.equal(result.reason, "no_conflict_to_take_over")
})

// --------------------------------------------------------------------------
// Coalescing
// --------------------------------------------------------------------------

test("rapid edits coalesce into one write instead of one write per keystroke", () => {
  const rootDir = tempRoot("coalesce")
  let writes = 0
  const store = createCodevalancheSessionSnapshotStore({
    rootDir,
    writeJsonFileAtomic: (filePath, value) => {
      writes += 1
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8")
    },
  })
  const clock = fixedClock()
  const { coordinator } = coordinatorOver(store, clock)

  coordinator.markDirty(content("h"))
  assert.equal(coordinator.flushIfDue().state, "saved")
  const writesAfterFirst = writes

  for (const body of ["he", "hel", "hell", "hello"]) {
    clock.advance(50)
    coordinator.markDirty(content(body))
    assert.equal(coordinator.flushIfDue().state, "deferred")
  }
  assert.equal(writes, writesAfterFirst)

  clock.advance(CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS)
  assert.equal(coordinator.flushIfDue().state, "saved")
  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.draft?.body, "hello")
})

test("flushIfDue on clean state is a no-op, not an empty write", () => {
  const rootDir = tempRoot("clean")
  let writes = 0
  const store = createCodevalancheSessionSnapshotStore({
    rootDir,
    writeJsonFileAtomic: (filePath, value) => {
      writes += 1
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8")
    },
  })
  const { coordinator } = coordinatorOver(store)
  assert.equal(coordinator.flushIfDue().state, "clean")
  assert.equal(writes, 0)
})

test("an explicit flush ignores the coalescing window so shutdown never drops work", () => {
  const rootDir = tempRoot("shutdown")
  const clock = fixedClock()
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  const { coordinator } = coordinatorOver(store, clock)

  coordinator.markDirty(content("typed one instant before quit"))
  assert.equal(coordinator.flushIfDue().state, "saved")
  clock.advance(5)
  coordinator.markDirty(content("and one more character"))
  assert.equal(coordinator.flushIfDue().state, "deferred")
  assert.equal(coordinator.flush().state, "saved")

  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.draft?.body, "and one more character")
})

test("re-flushing unchanged content does not write a new revision", () => {
  const store = createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("unchanged") })
  const { coordinator } = coordinatorOver(store)
  coordinator.markDirty(content("stable"))
  const first = coordinator.flush()
  assert.ok(first.state === "saved")

  coordinator.markDirty(content("stable"))
  assert.equal(coordinator.status().state, "saved")
  assert.equal(coordinator.flush().state, "clean")
  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.revision, first.revision)
})

// --------------------------------------------------------------------------
// Reconciling with a remote store
// --------------------------------------------------------------------------

/**
 * When the disk is behind a request, `save` cannot answer truthfully at call
 * time. These pin that the coordinator tracks what actually landed once the
 * caller reports it back, rather than what it optimistically assumed.
 */
function remoteCoordinator() {
  const accepted: CodevalancheSessionSnapshot[] = []
  const store: CodevalancheSessionSnapshotStore = {
    // Optimistic by necessity: the real answer arrives later via reconcile.
    save: (snapshot) => {
      accepted.push(snapshot)
      return { state: "saved", revision: snapshot.revision, savedAt: snapshot.savedAt }
    },
    load: () => ({ state: "empty" }),
    clear: () => {},
    paths: { directory: "", current: "", previous: "", lock: "" },
  }
  const clock = fixedClock(Date.UTC(2026, 7, 24, 10, 0, 0))
  return {
    accepted,
    clock,
    coordinator: createCodevalancheSessionAutosaveCoordinator({ store, writerId: "window-a", nowMs: clock.nowMs }),
  }
}

test("a remote save that succeeded pins the revision and time the server reported", () => {
  const { coordinator } = remoteCoordinator()
  coordinator.markDirty(content("hello"))
  coordinator.flush()

  const status = coordinator.reconcile({
    state: "saved",
    revision: 9,
    savedAt: "2026-08-24T10:00:00.000Z",
  })
  assert.equal(status.state, "saved")
  assert.equal(status.revision, 9)
  assert.equal(status.lastSavedAt, "2026-08-24T10:00:00.000Z")
  assert.equal(status.hasUnsavedWork, false)
})

test("a remote save that failed puts the work back and reports not-saved", () => {
  const { coordinator } = remoteCoordinator()
  coordinator.markDirty(content("work in progress"))
  coordinator.flush()

  const status = coordinator.reconcile({ state: "failed", reason: "network_unreachable" })
  assert.equal(status.state, "save_failed")
  assert.equal(status.lastError, "network_unreachable")
  assert.equal(status.hasUnsavedWork, true, "the unsent text must not be believed written")
  assert.equal(status.lastSavedAt, null)
})

test("words typed while a remote save was in flight survive that save failing", () => {
  const { coordinator, accepted, clock } = remoteCoordinator()
  coordinator.markDirty(content("half a sen"))
  coordinator.flush()
  // The request is on the wire; the person keeps typing.
  coordinator.markDirty(content("half a sentence, finished"))

  coordinator.reconcile({ state: "failed", reason: "network_unreachable" })
  clock.advance(CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS)
  coordinator.flush()
  // The retry carries the newest draft, never the older text the failed request held.
  assert.equal(accepted.at(-1)?.draft?.body, "half a sentence, finished")
})

test("a remote stale response adopts the record's revision so the next save can land", () => {
  const { coordinator, accepted } = remoteCoordinator()
  coordinator.markDirty(content("first"))
  coordinator.flush()
  assert.equal(accepted.at(-1)?.revision, 1)

  const status = coordinator.reconcile({ state: "stale", storedRevision: 12 })
  assert.equal(status.revision, 12)
  assert.equal(status.hasUnsavedWork, true)

  // Without adopting, every later save would keep proposing revision 2 and be
  // refused forever.
  coordinator.flush()
  assert.equal(accepted.at(-1)?.revision, 13)
})

test("a remote conflict names the other writer and holds the pending work", () => {
  const { coordinator } = remoteCoordinator()
  coordinator.markDirty(content("mine"))
  coordinator.flush()

  const status = coordinator.reconcile({ state: "conflict", storedRevision: 7, storedWriterId: "window-b" })
  assert.equal(status.state, "conflict")
  assert.equal(status.conflictingWriterId, "window-b")
  assert.equal(status.hasUnsavedWork, true)
})

test("reconciling a conflict then taking over saves the work that was held", () => {
  const { coordinator, accepted } = remoteCoordinator()
  coordinator.markDirty(content("mine"))
  coordinator.flush()
  coordinator.reconcile({ state: "conflict", storedRevision: 7, storedWriterId: "window-b" })

  const takenOver = coordinator.takeOverConflict()
  assert.ok(takenOver.state === "saved", `got ${takenOver.state}`)
  assert.equal(accepted.at(-1)?.draft?.body, "mine")
})
