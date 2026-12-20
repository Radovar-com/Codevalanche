/**
 * Reopening lands you where you were.
 *
 * The rule that keeps this from being annoying rather than helpful: an explicit
 * URL always wins. Restoring is a default for an empty route, never a redirect
 * away from somewhere the user asked to go.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { buildCodevalancheSessionSnapshot } from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { createCodevalancheSessionSnapshotStore } from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"
import { resolveCodevalancheSessionRestoreRoute } from "../../lib/codevalanche/recovery/sessionRestoreRoute.ts"

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `codevalanche-recovery-route-${label}-`))
}

const LAST_SESSION = () => ({ workspaceId: "ws_last", conversationId: "conv_last" })

test("an empty route opens the last project and conversation", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({ loadSnapshot: LAST_SESSION })
  assert.deepEqual(route, { workspaceId: "ws_last", conversationId: "conv_last", restored: true })
})

test("an explicit workspace is never overridden by the last session", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({
    requestedWorkspaceId: "ws_asked_for",
    loadSnapshot: LAST_SESSION,
  })
  assert.equal(route.workspaceId, "ws_asked_for")
  assert.equal(route.restored, false)
})

test("an explicit workspace with no conversation does not borrow one from another project", async () => {
  // Filling in `conv_last` here would open a conversation belonging to a
  // different workspace than the one the user asked for.
  const route = await resolveCodevalancheSessionRestoreRoute({
    requestedWorkspaceId: "ws_asked_for",
    loadSnapshot: LAST_SESSION,
  })
  assert.equal(route.conversationId, undefined)
})

test("an explicit conversation wins over the stored one within the restored project", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({
    requestedConversationId: "conv_asked_for",
    loadSnapshot: LAST_SESSION,
  })
  assert.equal(route.workspaceId, "ws_last")
  assert.equal(route.conversationId, "conv_asked_for")
})

test("no stored session leaves the route exactly as it arrived", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({ loadSnapshot: () => null })
  assert.deepEqual(route, { workspaceId: undefined, conversationId: undefined, restored: false })
})

test("a stored session with no project is not a route", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({
    loadSnapshot: () => ({ workspaceId: null, conversationId: "conv_last" }),
  })
  assert.equal(route.workspaceId, undefined)
  assert.equal(route.restored, false)
})

test("a load that throws never stops the studio from rendering", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({
    loadSnapshot: () => {
      throw new Error("user data root is unreadable")
    },
  })
  assert.deepEqual(route, { workspaceId: undefined, conversationId: undefined, restored: false })
})

test("blank route parameters are treated as absent, not as a workspace named ''", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({
    requestedWorkspaceId: "   ",
    requestedConversationId: "",
    loadSnapshot: LAST_SESSION,
  })
  assert.equal(route.workspaceId, "ws_last")
  assert.equal(route.restored, true)
})

// --------------------------------------------------------------------------
// Against a real durable record
// --------------------------------------------------------------------------

function seed(rootDir: string, conversationId: string | null, tenantId?: string) {
  createCodevalancheSessionSnapshotStore({ rootDir, tenantId }).save(buildCodevalancheSessionSnapshot({
    revision: 1,
    savedAt: "2026-08-24T10:00:00.000Z",
    writerId: "window-a",
    project: { workspaceId: "ws_real", workspaceRoot: "/tmp/p", label: "Real" },
    conversationId,
    draft: null,
    run: null,
  }))
}

test("the route is read from a real snapshot on disk", async () => {
  const userDataDir = tempRoot("real")
  seed(path.join(userDataDir, "session-recovery"), "conv_real")

  const route = await resolveCodevalancheSessionRestoreRoute({ env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir } })
  assert.deepEqual(route, { workspaceId: "ws_real", conversationId: "conv_real", restored: true })
})

test("a session recovered from the previous generation is still worth returning to", async () => {
  const userDataDir = tempRoot("previous")
  const recoveryRoot = path.join(userDataDir, "session-recovery")
  seed(recoveryRoot, "conv_real")
  createCodevalancheSessionSnapshotStore({ rootDir: recoveryRoot }).save(buildCodevalancheSessionSnapshot({
    revision: 2,
    savedAt: "2026-08-24T10:01:00.000Z",
    writerId: "window-a",
    project: { workspaceId: "ws_real", workspaceRoot: "/tmp/p", label: "Real" },
    conversationId: "conv_real",
    draft: null,
    run: null,
  }))
  // Tear the current generation, exactly as an interrupted write would.
  fs.writeFileSync(path.join(recoveryRoot, "session", "current.json"), "{ torn", "utf8")

  const route = await resolveCodevalancheSessionRestoreRoute({ env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir } })
  assert.equal(route.workspaceId, "ws_real")
  assert.equal(route.restored, true)
})

test("no user-data root leaves the route untouched instead of throwing", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({ env: {} })
  assert.deepEqual(route, { workspaceId: undefined, conversationId: undefined, restored: false })
})

test("a corrupt record leaves the route untouched", async () => {
  const userDataDir = tempRoot("corrupt")
  const sessionDir = path.join(userDataDir, "session-recovery", "session")
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, "current.json"), "{ not json", "utf8")
  fs.writeFileSync(path.join(sessionDir, "previous.json"), "{ also not json", "utf8")

  const route = await resolveCodevalancheSessionRestoreRoute({ env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir } })
  assert.equal(route.workspaceId, undefined)
  assert.equal(route.restored, false)
})

test("a complete but empty registry drops a stale pointer instead of restoring it", async () => {
  // Every project removed, last session still on one of them: with the empty
  // list read as "unknown" the stored id was restored, resolved as missing,
  // redirected to /studio, and restored again — a blank page forever.
  const route = await resolveCodevalancheSessionRestoreRoute({
    loadSnapshot: LAST_SESSION,
    knownWorkspaceIds: [],
    knownWorkspaceIdsComplete: true,
  })
  assert.equal(route.workspaceId, undefined)
  assert.equal(route.restored, false)
})

test("an empty list without the completeness flag still means unknown", async () => {
  const route = await resolveCodevalancheSessionRestoreRoute({ loadSnapshot: LAST_SESSION, knownWorkspaceIds: [] })
  assert.equal(route.restored, true)
})

test("startup ignores another profile and verifies the fallback checksum", async t => {
  const userDataDir = tempRoot("scope")
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }))
  const rootDir = path.join(userDataDir, "session-recovery")
  const { current, previous } = createCodevalancheSessionSnapshotStore({ rootDir }).paths
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  seed(rootDir, "mine", "alice")
  fs.renameSync(current, previous)
  seed(rootDir, "theirs", "bob")

  const restore = () => resolveCodevalancheSessionRestoreRoute({ env, tenantId: "alice" })
  assert.deepEqual(await restore(), { workspaceId: "ws_real", conversationId: "mine", restored: true })
  const tampered = JSON.parse(fs.readFileSync(previous, "utf8"))
  tampered.snapshot.conversationId = "wrong"
  fs.writeFileSync(previous, JSON.stringify(tampered))
  assert.equal((await restore()).restored, false)
})

test("missing recovery files and an unreadable generation leave startup available", async t => {
  const userDataDir = tempRoot("missing")
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  assert.equal((await resolveCodevalancheSessionRestoreRoute({ env })).restored, false)
  fs.mkdirSync(path.join(userDataDir, "session-recovery", "session", "current.json"), { recursive: true })
  assert.equal((await resolveCodevalancheSessionRestoreRoute({ env })).restored, false)
})

test("an explicit project and conversation never start snapshot I/O", async () => {
  let reads = 0
  const route = await resolveCodevalancheSessionRestoreRoute({
    requestedWorkspaceId: "linked", requestedConversationId: "thread",
    loadSnapshot: async () => { reads += 1; throw new Error("unexpected read") },
  })
  assert.deepEqual(route, { workspaceId: "linked", conversationId: "thread", restored: false })
  assert.equal(reads, 0)
})
