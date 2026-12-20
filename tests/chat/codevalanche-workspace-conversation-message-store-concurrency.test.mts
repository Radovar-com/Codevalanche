import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

import { withWorkspaceAtomicWriteTestObserver } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import {
  appendWorkspaceConversationMessages,
  CodevalancheWorkspaceConversationMessageSchema,
  completeWorkspaceConversationMessageRuntimeProjection,
  listWorkspaceConversationMessages,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createWorkspaceConversation } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 / REL-02: parallel writers in several processes lose nothing, and one
// append or update writes a bounded revision whatever the history size, all
// through the native atomic writer.

async function withWorkspace<T>(run: (input: { workspaceId: string; root: string; conversationIds: string[] }) => Promise<T>) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "r14-concurrency-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(temp, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(temp, "user-data"),
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "R14 concurrency", templateId: "general_code_project" })
      const conversationIds: string[] = []
      for (const title of ["A", "B", "C"]) conversationIds.push((await createWorkspaceConversation({ workspaceId: workspace.id, title })).id)
      return run({ workspaceId: workspace.id, root: workspace.rootDir, conversationIds })
    })
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
}

const message = (conversationId: string, id: string, body = id) => ({
  id, conversationId, role: "user" as const, title: "You", body, createdAt: "2026-10-02T00:00:00.000Z",
})

function spawnAppender(input: { workspaceId: string; conversationIds: string[]; prefix: string; count: number; goPath: string }) {
  const repo = process.cwd()
  const source = `
    await import(${JSON.stringify(pathToFileURL(path.join(repo, "tests/_helpers/declareTestRuntime.mts")).href)});
    const helpers = await import(${JSON.stringify(pathToFileURL(path.join(repo, "tests/_helpers/sessionTestHelpers.mts")).href)});
    helpers.registerRepositoryImportResolution();
    const fs = await import("node:fs/promises");
    const messages = await import(${JSON.stringify(pathToFileURL(path.join(repo, "lib/codevalanche/workspace/workspaceConversationMessages.ts")).href)});
    const input = JSON.parse(process.env.R14_APPENDER_INPUT);
    await fs.writeFile(input.goPath + "." + input.prefix + ".ready", "ready");
    while (true) { try { await fs.stat(input.goPath); break } catch { await new Promise((resolve) => setTimeout(resolve, 5)) } }
    for (let index = 0; index < input.count; index += 1) {
      const conversationId = input.conversationIds[index % input.conversationIds.length];
      await messages.appendWorkspaceConversationMessages({ workspaceId: input.workspaceId, conversationId, messages: [{
        id: input.prefix + "-" + index, conversationId, role: "user", title: "You", body: input.prefix + " " + index,
        createdAt: "2026-10-02T00:00:00.000Z",
      }] });
    }
  `
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types", "--experimental-specifier-resolution=node", "--input-type=module", "--eval", source,
    ], { cwd: repo, env: { ...process.env, R14_APPENDER_INPUT: JSON.stringify(input) }, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    child.stdout.on("data", (chunk) => { output += String(chunk) })
    child.stderr.on("data", (chunk) => { output += String(chunk) })
    child.on("error", reject)
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`appender ${input.prefix} exited ${code}: ${output}`)))
  })
}

async function runAppenders(input: { workspaceId: string; root: string; conversationIds: string[]; processes: number; count: number }) {
  const goPath = path.join(input.root, "r14-go")
  const children = Array.from({ length: input.processes }, (_, index) => spawnAppender({
    workspaceId: input.workspaceId, conversationIds: input.conversationIds, prefix: `p${index}`, count: input.count, goPath,
  }))
  const deadline = Date.now() + 60_000
  for (;;) {
    const ready = (await fs.readdir(input.root)).filter((name) => name.startsWith("r14-go.") && name.endsWith(".ready"))
    if (ready.length === input.processes) break
    if (Date.now() > deadline) throw new Error("appenders did not start")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await fs.writeFile(goPath, "go")
  const local = (async () => {
    for (let index = 0; index < input.count; index += 1) {
      const conversationId = input.conversationIds[index % input.conversationIds.length]
      await appendWorkspaceConversationMessages({ workspaceId: input.workspaceId, conversationId, messages: [message(conversationId, `local-${index}`)] })
    }
  })()
  await Promise.all([...children, local])
}

test("parallel appenders in four processes lose no row of a shared conversation", async () => {
  await withWorkspace(async ({ workspaceId, root, conversationIds: [a] }) => {
    await runAppenders({ workspaceId, root, conversationIds: [a], processes: 3, count: 12 })
    const ids = (await listWorkspaceConversationMessages({ workspaceId, conversationId: a })).map((row) => row.id)
    const expected = ["local", "p0", "p1", "p2"].flatMap((prefix) => Array.from({ length: 12 }, (_, index) => `${prefix}-${index}`))
    assert.deepEqual([...ids].sort(), expected.sort())
  })
})

test("processes racing to migrate one legacy ledger each keep every row", async () => {
  await withWorkspace(async ({ workspaceId, root, conversationIds }) => {
    const legacy = conversationIds.map((conversationId, index) => CodevalancheWorkspaceConversationMessageSchema.parse(
      message(conversationId, `legacy-${index}`),
    ))
    const ledgerPath = resolveCodevalancheWorkspaceInternalMetadataPath(root, ".creator/conversation-messages.json")
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
    await fs.writeFile(ledgerPath, JSON.stringify({ workspaceId, messages: legacy }), "utf8")
    const bytes = await fs.readFile(ledgerPath)
    await runAppenders({ workspaceId, root, conversationIds, processes: 2, count: 6 })
    const sha = createHash("sha256").update(bytes).digest("hex")
    assert.ok((await fs.readFile(resolveCodevalancheWorkspaceInternalMetadataPath(root, `.creator/conversation-messages.v1-${sha}.json`))).equals(bytes))
    const all: string[] = []
    for (const conversationId of conversationIds) {
      all.push(...(await listWorkspaceConversationMessages({ workspaceId, conversationId })).map((row) => row.id))
    }
    const expected = [
      ...legacy.map((row) => row.id),
      ...["local", "p0", "p1"].flatMap((prefix) => Array.from({ length: 6 }, (_, index) => `${prefix}-${index}`)),
    ]
    assert.deepEqual(all.sort(), expected.sort())
  })
})

test("in-process appends to several conversations at once lose nothing", async () => {
  await withWorkspace(async ({ workspaceId, conversationIds }) => {
    await Promise.all(Array.from({ length: 24 }, (_, index) => {
      const conversationId = conversationIds[index % conversationIds.length]
      return appendWorkspaceConversationMessages({ workspaceId, conversationId, messages: [message(conversationId, `parallel-${index}`)] })
    }))
    for (const [offset, conversationId] of conversationIds.entries()) {
      const ids = (await listWorkspaceConversationMessages({ workspaceId, conversationId })).map((row) => row.id).sort()
      assert.deepEqual(ids, Array.from({ length: 8 }, (_, index) => `parallel-${index * 3 + offset}`).sort())
    }
  })
})

async function snapshot(directory: string) {
  const files = new Map<string, string>()
  for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    files.set(path.resolve(file), createHash("sha256").update(await fs.readFile(file)).digest("hex"))
  }
  return files
}

async function measure(root: string, run: () => Promise<unknown>) {
  const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(root, ".creator/conversation-messages-v2")
  const before = await snapshot(storeRoot)
  const writes: Array<{ path: string; bytes: number }> = []
  await withWorkspaceAtomicWriteTestObserver(async (receipt) => { writes.push({ path: path.resolve(receipt.path), bytes: receipt.bytes }) }, run)
  const after = await snapshot(storeRoot)
  const changed = [...after.keys()].filter((file) => before.get(file) !== after.get(file) && !file.endsWith(".lock")).sort()
  // Conversation activity (conversations.json) is written outside the store, as before R14.
  return { writes: writes.filter((write) => write.path.startsWith(`${path.resolve(storeRoot)}${path.sep}`)), changed }
}

test("append and projection update write a bounded revision through the native writer, whatever the history size", async () => {
  await withWorkspace(async ({ workspaceId, root, conversationIds: [small, large] }) => {
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: small, messages: Array.from({ length: 10 }, (_, index) => message(small, `small-${index}`)) })
    for (let batch = 0; batch < 10; batch += 1) {
      await appendWorkspaceConversationMessages({ workspaceId, conversationId: large, messages: Array.from({ length: 200 }, (_, index) => ({
        ...message(large, `large-${batch}-${index}`, `${"history ".repeat(30)}${batch}-${index}`),
        role: index % 2 ? "assistant" as const : "user" as const,
      })) })
    }
    assert.equal((await listWorkspaceConversationMessages({ workspaceId, conversationId: large })).length, 2_000)
    const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(root, ".creator/conversation-messages-v2")
    let historyBytes = 0
    for (const entry of await fs.readdir(storeRoot, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) historyBytes += (await fs.stat(path.join(entry.parentPath, entry.name))).size
    }

    const results = []
    for (const conversationId of [small, large]) {
      const runId = `bounded-${conversationId}`
      const append = await measure(root, () => appendWorkspaceConversationMessages({
        workspaceId, conversationId, trustRuntimeProvenance: true, trustPersistedRunStatus: true,
        messages: [{ ...message(conversationId, `desktop-run-assistant:${runId}`, "one more answer"), role: "assistant", runId, runStatus: "completed" }],
      }))
      const update = await measure(root, () => completeWorkspaceConversationMessageRuntimeProjection({ workspaceId, conversationId, runId }))
      for (const measured of [append, update]) {
        // Every store file that changed was written by the native atomic writer.
        assert.deepEqual(measured.changed, [...new Set(measured.writes.map((write) => write.path))].sort())
      }
      results.push({ append, update })
    }
    const [smallResult, largeResult] = results
    for (const kind of ["append", "update"] as const) {
      assert.equal(largeResult[kind].writes.length, smallResult[kind].writes.length, `${kind}: same file count for 10 and 2,000 rows`)
      const written = largeResult[kind].writes.reduce((total, write) => total + write.bytes, 0)
      const writtenSmall = smallResult[kind].writes.reduce((total, write) => total + write.bytes, 0)
      assert.ok(Math.abs(written - writtenSmall) < 512, `${kind}: ${written} vs ${writtenSmall} bytes`)
      assert.ok(written * 200 < historyBytes, `${kind}: ${written} bytes written against ${historyBytes} bytes of history`)
    }
  })
})
