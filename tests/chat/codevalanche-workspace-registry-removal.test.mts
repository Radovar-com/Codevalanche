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

import {
  buildCodevalancheWorkspaceRegistryRemovalMarkerPath,
  isCodevalancheWorkspaceRemovedFromRegistry,
  markCodevalancheWorkspaceRemovedFromRegistry,
} from "../../lib/codevalanche/workspace/workspaceRegistryRemoval.ts"
import {
  createCodevalancheWorkspace,
  getCodevalancheWorkspace,
  listCodevalancheWorkspaces,
} from "../../lib/codevalanche/workspace/workspaceStore.ts"
import {
  createWorkspaceConversation,
  updateWorkspaceConversation,
} from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { appendWorkspaceConversationMessages } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { withWorkspaceAtomicWriteTestObserver } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import {
  buildEmptyEntitlementsConstraints,
  type SessionContext,
} from "../../lib/codevalanche/session/sessionTypes.ts"

test("removing a workspace from the registry unlists it and preserves every file on disk", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-registry-removal-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const kept = await createCodevalancheWorkspace({
      name: "Kept Project",
      templateId: "general_code_project",
      brief: "Registry removal coverage - kept.",
    })
    const removed = await createCodevalancheWorkspace({
      name: "Removed Project",
      templateId: "general_code_project",
      brief: "Registry removal coverage - removed.",
    })
    const sentinelPath = path.join(removed.rootDir, "sentinel.txt")
    await fs.writeFile(sentinelPath, "user data must survive registry removal\n", "utf8")
    const archived = await createWorkspaceConversation({
      workspaceId: removed.id,
      title: "Preserved archive",
    })
    await appendWorkspaceConversationMessages({
      workspaceId: removed.id,
      conversationId: archived.id,
      messages: [{
        id: "preserved-message",
        conversationId: archived.id,
        role: "user",
        title: "User",
        body: "Message bytes must survive registry removal.",
        createdAt: "2026-08-28T10:00:00.000Z",
      }],
    })
    await updateWorkspaceConversation({
      workspaceId: removed.id,
      conversationId: archived.id,
      archived: true,
    })
    const conversationsPath = path.join(removed.rootDir, ".creator", "conversations.json")
    const messagesPath = path.join(removed.rootDir, ".creator", "conversation-messages.json")
    const conversationsBeforeRemoval = await fs.readFile(conversationsPath)
    const messagesBeforeRemoval = await fs.readFile(messagesPath)

    const marker = await markCodevalancheWorkspaceRemovedFromRegistry({
      tenantId: removed.tenantId,
      workspaceId: removed.id,
      removedBy: "local-user",
    })
    assert.equal(marker.workspaceId, removed.id)
    await assert.rejects(
      () => updateWorkspaceConversation({
        workspaceId: removed.id,
        conversationId: archived.id,
        archived: false,
      }),
      /origin workspace is not in the live registry/i,
    )

    const listed = await listCodevalancheWorkspaces()
    assert.equal(listed.some((workspace) => workspace.id === removed.id), false)
    assert.equal(listed.some((workspace) => workspace.id === kept.id), true)

    // Every byte stays on disk: project root, sentinel content, marker file.
    await fs.access(removed.rootDir)
    assert.equal(await fs.readFile(sentinelPath, "utf8"), "user data must survive registry removal\n")
    assert.deepEqual(await fs.readFile(conversationsPath), conversationsBeforeRemoval)
    assert.deepEqual(await fs.readFile(messagesPath), messagesBeforeRemoval)
    const markerPath = buildCodevalancheWorkspaceRegistryRemovalMarkerPath({
      tenantId: removed.tenantId,
      workspaceId: removed.id,
    })
    const markerRaw = JSON.parse(await fs.readFile(markerPath, "utf8")) as { removedAt?: string }
    assert.equal(typeof markerRaw.removedAt, "string")

    // The workspace stays resolvable by id: restore = delete the marker file.
    assert.equal(
      (await getCodevalancheWorkspace(removed.id, { session: buildLocalOwnerSession() })).id,
      removed.id,
    )
    assert.equal(
      await isCodevalancheWorkspaceRemovedFromRegistry({ tenantId: removed.tenantId, workspaceId: removed.id }),
      true,
    )

    // Marking twice stays idempotent.
    await markCodevalancheWorkspaceRemovedFromRegistry({ tenantId: removed.tenantId, workspaceId: removed.id })
    assert.equal((await listCodevalancheWorkspaces()).some((workspace) => workspace.id === removed.id), false)

    // Deleting the marker relists the project without any other repair.
    await fs.rm(markerPath)
    assert.equal((await listCodevalancheWorkspaces()).some((workspace) => workspace.id === removed.id), true)

    let publishObserved!: () => void
    const observed = new Promise<void>((resolve) => { publishObserved = resolve })
    let releasePublish!: () => void
    const release = new Promise<void>((resolve) => { releasePublish = resolve })
    const concurrentRemoval = withWorkspaceAtomicWriteTestObserver(
      async (receipt) => {
        if (receipt.path !== markerPath) return
        publishObserved()
        await release
      },
      () => markCodevalancheWorkspaceRemovedFromRegistry({
        tenantId: removed.tenantId,
        workspaceId: removed.id,
      }),
      "before",
    )
    await observed
    const concurrentUnarchive = updateWorkspaceConversation({
      workspaceId: removed.id,
      conversationId: archived.id,
      archived: false,
    }).then(
      () => ({ refused: false, error: null }),
      (error: unknown) => ({ refused: true, error }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    releasePublish()
    await concurrentRemoval
    const concurrentOutcome = await concurrentUnarchive
    assert.equal(concurrentOutcome.refused, true)
    assert.match(
      concurrentOutcome.error instanceof Error ? concurrentOutcome.error.message : "",
      /origin workspace is not in the live registry/i,
    )
  } finally {
    restoreEnv("CODEVALANCHE_WORKSPACE_ROOT", previousWorkspaceRoot)
    restoreEnv("CODEVALANCHE_WORKSPACE_GIT_INIT", previousGitInit)
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function buildLocalOwnerSession(): SessionContext {
  const now = new Date().toISOString()
  return {
    claims: {
      tenantId: "local-dev",
      userId: "local-user",
      email: null,
      displayName: null,
      groups: [],
      provider: "local-dev",
      expiresAt: now,
      source: "local-dev",
      sourceVersion: null,
    },
    entitlements: {
      tenantId: "local-dev",
      userId: "local-user",
      globalRoles: ["owner"],
      projectRoles: {},
      apps: [],
      constraints: buildEmptyEntitlementsConstraints(),
      fetchedAt: now,
      validUntil: now,
      source: "local-dev",
      sourceVersion: null,
    },
    request: {
      requestId: "test-workspace-registry-removal",
      requestPath: "/api/codevalanche/workspaces/cws_test",
    },
  }
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}
