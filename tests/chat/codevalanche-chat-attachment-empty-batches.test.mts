import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { removeEmptyCodevalancheChatAttachmentBatchDirectories } from "../../lib/codevalanche/workspace/workspaceChatAttachmentEmptyBatches.ts"

/**
 * #79: the expiry pass removed unsent attachment files one by one and left
 * their `cab_*` batch folders behind, empty, forever. The pass now removes an
 * empty batch folder too: only a real one (never a link), only an empty one,
 * and only once it has been quiet for a minute.
 */

const OLD = new Date(Date.now() - 10 * 60_000)

async function exists(target: string) {
  return fs.lstat(target).then(() => true, () => false)
}

test("empty, quiet batch folders go; full, fresh, foreign-named and linked ones stay", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "attachment-batches-"))
  const attachments = path.join(root, ".creator", "chat-attachments")
  const outside = path.join(root, "outside")
  try {
    for (const name of ["cab_old_empty", "cab_fresh_empty", "cab_full", "notes"]) await fs.mkdir(path.join(attachments, name), { recursive: true })
    await fs.mkdir(outside)
    await fs.writeFile(path.join(attachments, "cab_full", "cwaa_1-shot.b64"), "AAAA")
    for (const name of ["cab_old_empty", "cab_full", "notes"]) await fs.utimes(path.join(attachments, name), OLD, OLD)
    if (process.platform === "win32") {
      const link = path.join(attachments, "cab_linked")
      assert.equal(spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", link, outside], { stdio: "pipe", windowsHide: true }).status, 0)
    }

    const removed = await removeEmptyCodevalancheChatAttachmentBatchDirectories({ attachmentsRoot: attachments })
    assert.equal(removed, 1)
    assert.equal(await exists(path.join(attachments, "cab_old_empty")), false)
    assert.equal(await exists(path.join(attachments, "cab_fresh_empty")), true, "an upload may have just made it")
    assert.equal(await exists(path.join(attachments, "cab_full", "cwaa_1-shot.b64")), true)
    assert.equal(await exists(path.join(attachments, "notes")), true, "only batch-shaped names")
    if (process.platform === "win32") {
      assert.equal(await exists(path.join(attachments, "cab_linked")), true, "a junction is never removed")
      assert.equal(await exists(outside), true, "nor what it points to")
      await fs.rm(path.join(attachments, "cab_linked"), { force: true }).catch(() => fs.rmdir(path.join(attachments, "cab_linked")))
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("an attachments folder that is itself a link is left alone", { skip: process.platform !== "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "attachment-batches-linked-"))
  const elsewhere = path.join(root, "elsewhere")
  const creator = path.join(root, ".creator")
  try {
    await fs.mkdir(path.join(elsewhere, "cab_empty"), { recursive: true })
    await fs.utimes(path.join(elsewhere, "cab_empty"), OLD, OLD)
    await fs.mkdir(creator)
    assert.equal(spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", path.join(creator, "chat-attachments"), elsewhere], { stdio: "pipe", windowsHide: true }).status, 0)
    assert.equal(await removeEmptyCodevalancheChatAttachmentBatchDirectories({ attachmentsRoot: path.join(creator, "chat-attachments") }), 0)
    assert.equal(await exists(path.join(elsewhere, "cab_empty")), true)
    await fs.rm(path.join(creator, "chat-attachments"), { force: true }).catch(() => fs.rmdir(path.join(creator, "chat-attachments")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("the expiry pass itself removes a project's empty batch folders", async () => {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "attachment-batches-expiry-"))
  const previous = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storage
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  try {
    const { createCodevalancheWorkspace } = await import("../../lib/codevalanche/workspace/workspaceStore.ts")
    const { collectExpiredCodevalancheWorkspaceChatAttachments } = await import("../../lib/codevalanche/workspace/workspaceChatAttachments.ts")
    const workspace = await createCodevalancheWorkspace({ name: "Batches", templateId: "general_code_project", brief: "x" })
    const leftover = path.join(workspace.rootDir, ".creator", "chat-attachments", "cab_expired_long_ago")
    await fs.mkdir(leftover, { recursive: true })
    await fs.utimes(leftover, OLD, OLD)
    await collectExpiredCodevalancheWorkspaceChatAttachments({ workspaceId: workspace.id })
    assert.equal(await exists(leftover), false)
  } finally {
    if (previous === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previous
    if (previousGit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGit
    await fs.rm(storage, { recursive: true, force: true })
  }
})
