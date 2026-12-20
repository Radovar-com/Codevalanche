/**
 * A restored pointer is Codevalanche's choice, not the user's. It must degrade.
 *
 * `resolveCodevalancheSessionRestoreRoute` documents restoring as "a default, not a
 * redirect", but the value it produced was handed to the route resolvers, which
 * cannot tell a restored id from one the user typed. So a project deleted since
 * last session — or a conversation that is gone — turned the next launch into
 * "Project could not be found" / "The requested conversation no longer exists",
 * a dead end with no sidebar selection, produced entirely by Codevalanche's own
 * stale record.
 *
 * An id the USER supplied must still say "not found": they asked for something
 * specific and deserve to be told it is gone. The two cases are only
 * distinguishable at the restore boundary, which is why the check lives there.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { resolveCodevalancheStudioWorkspaceRoute } from "../../app/studio/codevalancheStudioRouteResolution.ts"
import { resolveCodevalancheSessionRestoreRoute } from "../../lib/codevalanche/recovery/sessionRestoreRoute.ts"

type RoutableWorkspace = Parameters<typeof resolveCodevalancheStudioWorkspaceRoute>[0]["workspaces"][number]

const LIVE: RoutableWorkspace[] = [
  { id: "ws_live", name: "Live project", projectContextId: null } as RoutableWorkspace,
]

test("a restored project that no longer exists is dropped, not turned into a dead end", async () => {
  const restore = await resolveCodevalancheSessionRestoreRoute({
    knownWorkspaceIds: LIVE.map((workspace) => workspace.id),
    loadSnapshot: () => ({ workspaceId: "ws_deleted", conversationId: "conv_gone" }),
  })
  assert.equal(restore.restored, false, "a pointer that cannot be honoured is not a restore")
  assert.equal(restore.workspaceId, undefined)
  assert.equal(
    restore.conversationId,
    undefined,
    "a conversation from a project that is gone must not be carried into another one",
  )

  const route = resolveCodevalancheStudioWorkspaceRoute({
    workspaces: LIVE,
    requestedWorkspaceId: restore.workspaceId,
    projectContext: null,
  })
  assert.notEqual(route.kind, "missing", "the stale record still produced the dead-end screen")
  assert.deepEqual(route, { kind: "selected", workspaceId: "ws_live" })
})

test("a restored project that still exists is honoured exactly as before", async () => {
  const restore = await resolveCodevalancheSessionRestoreRoute({
    knownWorkspaceIds: ["ws_live", "ws_other"],
    loadSnapshot: () => ({ workspaceId: "ws_live", conversationId: "conv_last" }),
  })
  assert.deepEqual(restore, { workspaceId: "ws_live", conversationId: "conv_last", restored: true })
})

test("a project the USER asked for is still reported missing", async () => {
  // The distinction the whole fix rests on: an explicit id short-circuits
  // before the known-id check, so a deliberate deep link to something deleted
  // still says so instead of silently opening something else.
  const restore = await resolveCodevalancheSessionRestoreRoute({
    knownWorkspaceIds: LIVE.map((workspace) => workspace.id),
    requestedWorkspaceId: "ws_deleted",
    loadSnapshot: () => ({ workspaceId: "ws_live", conversationId: "conv_last" }),
  })
  assert.deepEqual(restore, { workspaceId: "ws_deleted", conversationId: undefined, restored: false })

  const route = resolveCodevalancheStudioWorkspaceRoute({
    workspaces: LIVE,
    requestedWorkspaceId: restore.workspaceId,
    projectContext: null,
  })
  assert.deepEqual(route, { kind: "missing", requestedWorkspaceId: "ws_deleted" })
})

test("without a known-id list the behaviour is unchanged, so no caller is broken by adopting it", async () => {
  const restore = await resolveCodevalancheSessionRestoreRoute({
    loadSnapshot: () => ({ workspaceId: "ws_deleted", conversationId: "conv_gone" }),
  })
  assert.deepEqual(restore, { workspaceId: "ws_deleted", conversationId: "conv_gone", restored: true })
})

test("an empty known-id list is treated as 'nothing is known', not as 'nothing exists'", async () => {
  // A caller that could not read the workspace list must not have its restore
  // silently deleted; that would trade a rare dead end for a common one.
  const restore = await resolveCodevalancheSessionRestoreRoute({
    knownWorkspaceIds: [],
    loadSnapshot: () => ({ workspaceId: "ws_last", conversationId: "conv_last" }),
  })
  assert.deepEqual(restore, { workspaceId: "ws_last", conversationId: "conv_last", restored: true })
})

test("the studio page passes the workspaces it loaded into the restore decision", () => {
  // The fix is only real if the one production caller supplies the list.
  const source = readFileSync(
    path.join(import.meta.dirname, "../..", "app", "studio", "page.tsx"),
    "utf8",
  )
  const call = source.match(/resolveCodevalancheSessionRestoreRoute\(\{[\s\S]{0,1200}?\n {4}\}\)/)?.[0]
  assert.ok(call, "the restore call in app/studio/page.tsx could not be located")
  assert.match(
    call,
    /knownWorkspaceIds/,
    "app/studio/page.tsx restores without telling the resolver which projects still exist",
  )
})
