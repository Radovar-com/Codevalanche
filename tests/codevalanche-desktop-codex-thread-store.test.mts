import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  checkoutCodevalancheDesktopCodexThreadRecord,
  deleteCodevalancheDesktopCodexThreadRecord,
  readCodevalancheDesktopCodexThreadRecord,
  resolveCodevalancheDesktopCodexThreadStorePath,
  upsertCodevalancheDesktopCodexThreadRecord,
} from "../lib/desktop/chat/codevalancheDesktopCodexThreadStore.ts"
// Namespace import on purpose: the v2 surface is asserted case by case, so a
// missing export fails the one case that needs it instead of unlinking the file.
import * as threadStore from "../lib/desktop/chat/codevalancheDesktopCodexThreadStore.ts"
import {
  type CodevalancheAccountIdentity,
} from "../lib/ai/codevalancheProviderContracts.ts"
import { deriveCodevalancheProviderConnection } from "../lib/ai/codevalancheProviderConnectionDerivation.ts"

const CODEX_HOME_A = path.join(os.tmpdir(), "codevalanche-codex-home-alpha")
const CODEX_HOME_B = path.join(os.tmpdir(), "codevalanche-codex-home-beta")

function account(overrides: Partial<CodevalancheAccountIdentity> = {}): CodevalancheAccountIdentity {
  return {
    driverId: "codex",
    accountRef: "acct_alpha",
    credentialScope: "scope-alpha-1",
    ...overrides,
  }
}

function identity(overrides: {
  account?: CodevalancheAccountIdentity
  modelId?: string
  codexHome?: string
} = {}) {
  return {
    account: overrides.account ?? account(),
    modelId: overrides.modelId ?? "gpt-5-codex",
    codexHome: overrides.codexHome ?? CODEX_HOME_A,
  }
}

async function storeFixture(label: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), `codevalanche-codex-thread-${label}-`))
  const env = { CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH: path.join(root, "codex-threads.json") }
  return {
    root,
    env,
    storePath: env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH,
    io: {
      readText: (filePath: string) => readFile(filePath, "utf8"),
      writeText: (filePath: string, text: string) => writeFile(filePath, text, "utf8"),
    },
  }
}

test("application context checkpoints survive restart and ordinary upsert only for their exact thread binding", async () => {
  const fixture = await storeFixture("application-context")
  const fields = { ...fixture.io, env: fixture.env, workspaceId: "ws", conversationId: "chat", threadId: "thread-context", identity: identity() }
  const checkpoint = { valueSha256: "1".repeat(64), bindingSha256: "2".repeat(64), source: "additional_context" as const }
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, applicationContext: checkpoint })
  assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({ ...fields }))?.applicationContext, checkpoint)
  await upsertCodevalancheDesktopCodexThreadRecord(fields)
  assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord(fields))?.applicationContext, checkpoint)
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, threadId: "replacement-thread" })
  assert.equal((await readCodevalancheDesktopCodexThreadRecord(fields))?.applicationContext, undefined)
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, applicationContext: checkpoint })
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, applicationContext: null })
  assert.equal((await readCodevalancheDesktopCodexThreadRecord(fields))?.applicationContext, undefined)
  await assert.rejects(upsertCodevalancheDesktopCodexThreadRecord({ ...fields, applicationContext: { ...checkpoint, valueSha256: "invalid" } }), /invalid_application_context/u)
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, threadId: "replacement-thread" })
  assert.equal(await threadStore.updateCodevalancheDesktopCodexThreadApplicationContext({ ...fields, applicationContext: checkpoint }), false)
  assert.equal((await readCodevalancheDesktopCodexThreadRecord(fields))?.threadId, "replacement-thread", "late ACK cannot restore a superseded mapping")
})

test("a verified native account refresh resumes only the same account, home and model", async () => {
  const fixture = await storeFixture("verified-account-refresh")
  const original = identity()
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fixture.io, env: fixture.env, workspaceId: "ws", conversationId: "chat", threadId: "thread-before-refresh", identity: original })
  const refreshed = identity({ account: account({ credentialScope: "scope-alpha-refreshed" }) })
  const read = (claimed: ReturnType<typeof identity>) => readCodevalancheDesktopCodexThreadRecord({
    env: fixture.env, readText: fixture.io.readText, workspaceId: "ws", conversationId: "chat",
    identity: claimed, requireBoundIdentity: true, allowVerifiedAccountRefresh: true,
  })
  assert.equal((await read(refreshed))?.threadId, "thread-before-refresh")
  for (const mismatch of [
    identity({ account: account({ accountRef: "acct_other", credentialScope: "scope-other" }) }),
    identity({ modelId: "another-model" }),
    identity({ codexHome: CODEX_HOME_B }),
  ]) assert.equal(await read(mismatch), null)
  const apiIdentity = identity({ account: account({ driverId: "openai", accountRef: null, credentialScope: "api-key-a" }) })
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fixture.io, env: fixture.env, workspaceId: "ws", conversationId: "chat", threadId: "api-thread", identity: apiIdentity })
  assert.equal(await read(identity({ account: { ...apiIdentity.account, credentialScope: "api-key-b" } })), null, "API-key rotation cannot claim a prior credential's history")
})

test("N1: verified refresh compaction clears only the exact native history's resume family and preserves records", async () => {
  const fixture = await storeFixture("context-refresh-compaction")
  const current = identity({ modelId: "model-B", account: account({ credentialScope: "scope-alpha-refreshed" }) })
  const rows = [
    { label: "old credential/model", claimed: identity({ modelId: "model-A" }), threadId: "shared-native-thread", clear: true },
    { label: "current credential/model", claimed: current, threadId: "shared-native-thread", clear: true },
    { label: "current credential/other model", claimed: identity({ modelId: "model-C", account: current.account }), threadId: "shared-native-thread", clear: true },
    { label: "same-history alias", claimed: identity({ modelId: "model-D" }), threadId: "shared-native-thread", workspaceId: "other-workspace", conversationId: "other-conversation", clear: true },
    { label: "other thread", claimed: identity({ modelId: "other-thread-model" }), threadId: "another-native-thread", clear: false },
    { label: "other home/pin", claimed: identity({ codexHome: CODEX_HOME_B }), threadId: "shared-native-thread", clear: false },
    { label: "other account", claimed: identity({ account: account({ accountRef: "acct_beta" }) }), threadId: "shared-native-thread", clear: false },
    { label: "other driver", claimed: identity({ account: account({ driverId: "openai", accountRef: null, credentialScope: "api-key-a" }) }), threadId: "shared-native-thread", clear: false },
  ]
  const checkpoint = { valueSha256: "1".repeat(64), bindingSha256: "2".repeat(64), source: "additional_context" as const }
  const usageCheckpoint = { format: "codevalanche.codex_cli.usage_checkpoint.v1" as const, input_tokens: 20, cached_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 }
  for (const row of rows) await upsertCodevalancheDesktopCodexThreadRecord({ env: fixture.env, ...fixture.io,
    workspaceId: row.workspaceId ?? "ws", conversationId: row.conversationId ?? "chat", threadId: row.threadId,
    identity: row.claimed, applicationContext: checkpoint, usageCheckpoint })
  const before = JSON.parse(await readFile(fixture.storePath, "utf8"))
  assert.equal(await threadStore.updateCodevalancheDesktopCodexThreadApplicationContext({ env: fixture.env, ...fixture.io,
    workspaceId: "ws", conversationId: "chat", threadId: "shared-native-thread", identity: current,
    applicationContext: null, allowVerifiedAccountRefresh: true }), true)
  const after = JSON.parse(await readFile(fixture.storePath, "utf8"))
  assert.equal(after.records.length, before.records.length, "compaction cannot remove history mappings")
  for (const row of rows) {
    const binding = threadStore.deriveCodevalancheDesktopCodexThreadBinding(row.claimed)
    const find = (doc: typeof before) => doc.records.find((record: { binding: unknown }) => JSON.stringify(record.binding) === JSON.stringify(binding))
    const prior = find(before), actual = find(after)
    const { applicationContext: _previous, ...retained } = prior
    assert.deepEqual(actual, row.clear ? retained : prior, row.label)
  }
})

test("N1: unverified credential rotation and BYOK rotation do not join the invalidation family", async () => {
  for (const driverId of ["codex", "openai"] as const) {
    const fixture = await storeFixture(`context-unverified-${driverId}`)
    const old = identity({ account: account({ driverId, accountRef: driverId === "codex" ? "acct_alpha" : null, credentialScope: "old-scope" }) })
    const current = identity({ modelId: "model-B", account: { ...old.account, credentialScope: "new-scope" } })
    const checkpoint = { valueSha256: "1".repeat(64), bindingSha256: "2".repeat(64), source: "additional_context" as const }
    const fields = { env: fixture.env, ...fixture.io, workspaceId: "ws", conversationId: "chat", threadId: "shared-native-thread" }
    await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, identity: old, applicationContext: checkpoint })
    await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, identity: current, applicationContext: checkpoint })
    assert.equal(await threadStore.updateCodevalancheDesktopCodexThreadApplicationContext({ ...fields, identity: current,
      applicationContext: null, ...(driverId === "openai" ? { allowVerifiedAccountRefresh: true } : {}) }), true)
    assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({ ...fields, identity: old }))?.applicationContext, checkpoint, driverId)
    assert.equal((await readCodevalancheDesktopCodexThreadRecord({ ...fields, identity: current }))?.applicationContext, undefined)
    assert.equal(await threadStore.updateCodevalancheDesktopCodexThreadApplicationContext({ ...fields, identity: current,
      threadId: "superseded-thread", applicationContext: null, allowVerifiedAccountRefresh: true }), false)
    assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({ ...fields, identity: old }))?.applicationContext, checkpoint, "a stale native thread cannot clear anything")
  }
})

test("N1: a positive delivery checkpoint remains confined to its exact model and credential", async () => {
  const fixture = await storeFixture("context-positive-scope")
  const fields = { env: fixture.env, ...fixture.io, workspaceId: "ws", conversationId: "chat", threadId: "shared-native-thread" }
  const old = identity(), current = identity({ modelId: "model-B", account: account({ credentialScope: "scope-refreshed" }) })
  const previous = { valueSha256: "1".repeat(64), bindingSha256: "2".repeat(64), source: "additional_context" as const }
  const delivered = { valueSha256: "3".repeat(64), bindingSha256: "4".repeat(64), source: "additional_context" as const }
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, identity: old, applicationContext: previous })
  await upsertCodevalancheDesktopCodexThreadRecord({ ...fields, identity: current })
  assert.equal(await threadStore.updateCodevalancheDesktopCodexThreadApplicationContext({ ...fields, identity: current,
    applicationContext: delivered, allowVerifiedAccountRefresh: true }), true)
  assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({ ...fields, identity: old }))?.applicationContext, previous)
  assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({ ...fields, identity: current }))?.applicationContext, delivered)
})

test("Codex thread store persists, replaces, and deletes conversation thread ids", async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-store-"))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(env)
  assert.equal(storePath, path.join(userDataDir, "codex-threads.json"))

  const first = await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    writeText: (filePath, text) => writeFile(filePath, text, "utf8"),
    workspaceId: "workspace_1",
    conversationId: "conversation_1",
    threadId: "thread_first",
    now: () => "2026-06-05T00:00:00.000Z",
  })
  assert.equal(first?.threadId, "thread_first")

  const replaced = await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    writeText: (filePath, text) => writeFile(filePath, text, "utf8"),
    workspaceId: "workspace_1",
    conversationId: "conversation_1",
    threadId: "thread_second",
    now: () => "2026-06-05T00:01:00.000Z",
  })
  assert.equal(replaced?.threadId, "thread_second")

  const read = await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    workspaceId: "workspace_1",
    conversationId: "conversation_1",
  })
  assert.equal(read?.threadId, "thread_second")

  const deleted = await deleteCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    writeText: (filePath, text) => writeFile(filePath, text, "utf8"),
    workspaceId: "workspace_1",
    conversationId: "conversation_1",
  })
  assert.equal(deleted, true)
  const afterDelete = await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    workspaceId: "workspace_1",
    conversationId: "conversation_1",
  })
  assert.equal(afterDelete, null)
})

test("Codex thread store preserves prior records for another conversation in the same workspace", async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-conversations-"))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  const io = {
    readText: (filePath: string) => readFile(filePath, "utf8"),
    writeText: (filePath: string, text: string) => writeFile(filePath, text, "utf8"),
  }
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_shared",
    conversationId: "conversation_first",
    threadId: "thread_first",
  })
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_shared",
    conversationId: "conversation_second",
    threadId: "thread_second",
  })

  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_shared",
    conversationId: "conversation_first",
  }))?.threadId, "thread_first")
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_shared",
    conversationId: "conversation_second",
  }))?.threadId, "thread_second")
})

test("Codex thread store atomically persists the cumulative usage checkpoint with its thread", async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-usage-"))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  const io = {
    readText: (filePath: string) => readFile(filePath, "utf8"),
    writeText: (filePath: string, text: string) => writeFile(filePath, text, "utf8"),
  }
  const usageCheckpoint = {
    format: "codevalanche.codex_cli.usage_checkpoint.v1" as const,
    input_tokens: 10_000_000,
    cached_input_tokens: 9_000_000,
    output_tokens: 100_000,
    reasoning_output_tokens: 50_000,
  }

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_usage",
    conversationId: "conversation_usage",
    threadId: "thread_usage",
    usageCheckpoint,
    now: () => "2026-07-27T10:00:00.000Z",
  })

  const stored = await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_usage",
    conversationId: "conversation_usage",
  })
  assert.deepEqual(stored, {
    workspaceId: "workspace_usage",
    conversationId: "conversation_usage",
    binding: null,
    threadId: "thread_usage",
    usageCheckpoint,
    updatedAt: "2026-07-27T10:00:00.000Z",
  })
  assert.equal(
    Object.prototype.hasOwnProperty.call(stored?.usageCheckpoint, "cache_write_input_tokens"),
    false,
    "a legacy checkpoint must preserve unknown cache-write usage as absent",
  )

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_usage",
    conversationId: "conversation_usage",
    threadId: "thread_usage",
  })
  assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_usage",
    conversationId: "conversation_usage",
  }))?.usageCheckpoint, usageCheckpoint, "legacy id-only writes must not erase a same-thread checkpoint")

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_usage",
    conversationId: "conversation_usage",
    threadId: "thread_usage",
    usageCheckpoint: null,
  })
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_usage",
    conversationId: "conversation_usage",
  }))?.usageCheckpoint, undefined, "an explicit null durably invalidates the prior checkpoint")
})

test("Codex reads the pre-rename thread document and SDK usage checkpoint formats", async () => {
  const record = await readCodevalancheDesktopCodexThreadRecord({
    workspaceId: "workspace_pre_rename",
    conversationId: "conversation_pre_rename",
    readText: async () => JSON.stringify({
      format: "creator.desktop.codex_threads.v2",
      records: [{
        workspaceId: "workspace_pre_rename",
        conversationId: "conversation_pre_rename",
        binding: null,
        threadId: "thread_pre_rename",
        usageCheckpoint: {
          format: "creator.codex_sdk.usage_checkpoint.v1",
          input_tokens: 11,
          cached_input_tokens: 3,
          output_tokens: 5,
          reasoning_output_tokens: 2,
        },
        updatedAt: "2026-08-27T00:00:00.000Z",
      }],
    }),
  })

  assert.equal(record?.threadId, "thread_pre_rename")
  assert.deepEqual(record?.usageCheckpoint, {
    format: "codevalanche.codex_cli.usage_checkpoint.v1",
    input_tokens: 11,
    cached_input_tokens: 3,
    output_tokens: 5,
    reasoning_output_tokens: 2,
  })
})

test("Codex thread store resolves a durable platform fallback when desktop env is missing", async () => {
  const localAppData = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-localappdata-"))
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath({ LOCALAPPDATA: localAppData })
  assert.equal(storePath, path.join(localAppData, "CodevalancheDesktop", "codex-threads.json"))
})

test("Codex thread checkout removes only the exact expected native thread", async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-checkout-"))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  const io = {
    readText: (filePath: string) => readFile(filePath, "utf8"),
    writeText: (filePath: string, text: string) => writeFile(filePath, text, "utf8"),
  }
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_checkout",
    conversationId: "conversation_checkout",
    threadId: "thread_expected",
  })

  assert.equal(await checkoutCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_checkout",
    conversationId: "conversation_checkout",
    threadId: "thread_wrong",
  }), false)
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_checkout",
    conversationId: "conversation_checkout",
  }))?.threadId, "thread_expected")

  assert.equal(await checkoutCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_checkout",
    conversationId: "conversation_checkout",
    threadId: "thread_expected",
  }), true)
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_checkout",
    conversationId: "conversation_checkout",
  }), null)
})

test("Codex thread store serializes concurrent mutations without losing either record", async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-concurrent-"))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  const delayedSnapshotRead = async (filePath: string) => {
    let snapshot: string | null = null
    try {
      snapshot = await readFile(filePath, "utf8")
    } catch {
      snapshot = null
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    if (snapshot === null) {
      const missing = new Error("missing") as NodeJS.ErrnoException
      missing.code = "ENOENT"
      throw missing
    }
    return snapshot
  }
  const writeText = (filePath: string, text: string) => writeFile(filePath, text, "utf8")

  await Promise.all([
    upsertCodevalancheDesktopCodexThreadRecord({
      env,
      readText: delayedSnapshotRead,
      writeText,
      workspaceId: "workspace_a",
      conversationId: "conversation_shared",
      threadId: "thread_a",
    }),
    upsertCodevalancheDesktopCodexThreadRecord({
      env,
      readText: delayedSnapshotRead,
      writeText,
      workspaceId: "workspace_b",
      conversationId: "conversation_shared",
      threadId: "thread_b",
    }),
  ])

  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    workspaceId: "workspace_a",
    conversationId: "conversation_shared",
  }))?.threadId, "thread_a")
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    workspaceId: "workspace_b",
    conversationId: "conversation_shared",
  }))?.threadId, "thread_b")
})

test("Codex thread store aborts after a temp write without replacing the prior record", async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-abort-"))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userDataDir }
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(env)
  assert.ok(storePath)
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    writeText: (filePath, text) => writeFile(filePath, text, "utf8"),
    workspaceId: "workspace_abort",
    conversationId: "conversation_abort",
    threadId: "thread_prior",
  })
  const priorBytes = await readFile(storePath, "utf8")
  const controller = new AbortController()
  let releaseTempWrite!: () => void
  const tempWriteBlocked = new Promise<void>((resolve) => { releaseTempWrite = resolve })
  let tempWritten!: () => void
  const tempWriteComplete = new Promise<void>((resolve) => { tempWritten = resolve })
  let renameCalls = 0
  let tempPath = ""
  const mutation = upsertCodevalancheDesktopCodexThreadRecord({
    env,
    signal: controller.signal,
    readText: (filePath) => readFile(filePath, "utf8"),
    async writeText(filePath, text) {
      await writeFile(filePath, text, "utf8")
      tempPath = filePath
      tempWritten()
      await tempWriteBlocked
      throw new Error("temp write failed after cancel")
    },
    async renameFile(sourcePath, destinationPath) {
      renameCalls += 1
      await writeFile(destinationPath, await readFile(sourcePath, "utf8"), "utf8")
    },
    removeFile: async (filePath) => {
      assert.equal(filePath, tempPath)
      await import("node:fs/promises").then(({ unlink }) => unlink(filePath))
    },
    workspaceId: "workspace_abort",
    conversationId: "conversation_abort",
    threadId: "thread_late",
  })
  await tempWriteComplete
  controller.abort("codevalanche_desktop_cancelled_by_user")
  releaseTempWrite()

  await assert.rejects(mutation, { name: "AbortError", code: "ABORT_ERR" })
  assert.equal(renameCalls, 0)
  assert.equal(await readFile(storePath, "utf8"), priorBytes)
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    workspaceId: "workspace_abort",
    conversationId: "conversation_abort",
  }))?.threadId, "thread_prior")
  await assert.rejects(readFile(tempPath, "utf8"))
})

test("Codex thread store fails closed on unavailable readers and corrupt documents", async () => {
  const env = { CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH: path.join(await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-invalid-")), "store.json") }
  const base = { env, workspaceId: "workspace_invalid", conversationId: "conversation_invalid" }
  await assert.rejects(readCodevalancheDesktopCodexThreadRecord(base as never), /codevalanche_desktop_codex_thread_store_reader_required/)

  const denied = new Error("denied") as NodeJS.ErrnoException
  denied.code = "EACCES"
  await assert.rejects(readCodevalancheDesktopCodexThreadRecord({ ...base, async readText() { throw denied } }), (error: unknown) =>
    (error as NodeJS.ErrnoException).code === "EACCES")
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({ ...base, readText: async () => "{" }), null)

  for (const text of [
    JSON.stringify({ format: "wrong", records: [] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v1", records: {} }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v1", records: [{ workspaceId: "w", conversationId: "c", threadId: "", updatedAt: "2026-01-01T00:00:00.000Z" }] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v1", records: [{ workspaceId: "w", conversationId: "c", threadId: "t", updatedAt: "" }] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v1", records: [{ workspaceId: "w", conversationId: "c", threadId: "t", updatedAt: "0" }] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v1", records: [{ workspaceId: "w", conversationId: "c", threadId: "t", updatedAt: "2026-02-30T00:00:00.000Z" }] }),
    JSON.stringify({
      format: "codevalanche.desktop.codex_threads.v1",
      records: [{
        workspaceId: "w",
        conversationId: "c",
        threadId: "t",
        updatedAt: "2026-07-27T00:00:00.000Z",
        usageCheckpoint: {
          format: "codevalanche.codex_cli.usage_checkpoint.v1",
          input_tokens: 10,
          cached_input_tokens: 11,
          output_tokens: 1,
          reasoning_output_tokens: 0,
        },
      }],
    }),
  ]) {
    await assert.rejects(readCodevalancheDesktopCodexThreadRecord({ ...base, async readText() { return text } }))
  }

  const legacy = await readCodevalancheDesktopCodexThreadRecord({
    ...base,
    async readText() {
      return JSON.stringify({ format: "codevalanche.desktop.codex_threads.v1", records: [{ workspaceId: base.workspaceId, conversationId: base.conversationId, threadId: "thread_legacy" }] })
    },
  })
  assert.equal(legacy?.updatedAt, new Date(0).toISOString())
})

test("Codex thread store treats invoked rename as the commit boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-thread-rename-wins-"))
  const env = { CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH: path.join(root, "store.json") }
  const controller = new AbortController()
  const committed = await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    signal: controller.signal,
    readText: (filePath) => readFile(filePath, "utf8"),
    writeText: (filePath, text) => writeFile(filePath, text, "utf8"),
    async renameFile(sourcePath, destinationPath) {
      await writeFile(destinationPath, await readFile(sourcePath, "utf8"), "utf8")
      controller.abort("codevalanche_desktop_cancelled_by_user")
    },
    workspaceId: "workspace_commit",
    conversationId: "conversation_commit",
    threadId: "thread_committed",
  })
  assert.equal(committed?.threadId, "thread_committed")
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    workspaceId: "workspace_commit",
    conversationId: "conversation_commit",
  }))?.threadId, "thread_committed")

  const priorBytes = await readFile(env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH, "utf8")
  let renameAttempts = 0
  let failedTempPath = ""
  await assert.rejects(upsertCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    async writeText(filePath, text) { failedTempPath = filePath; await writeFile(filePath, text, "utf8") },
    async renameFile() { renameAttempts += 1; throw new Error("sharing violation") },
    workspaceId: "workspace_commit",
    conversationId: "conversation_commit",
    threadId: "thread_must_not_commit",
  }), /sharing violation/)
  assert.equal(renameAttempts, 1)
  assert.equal(await readFile(env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH, "utf8"), priorBytes)
  await assert.rejects(readFile(failedTempPath, "utf8"))
})

// ---------------------------------------------------------------------------
// v2: a persisted thread belongs to one account, one credential, one model and
// one CODEX_HOME. Everything below pins that key.
// ---------------------------------------------------------------------------

test("v2: a thread issued under one account is not resumable under another", async () => {
  const { env, io } = await storeFixture("identity-account")
  const issuer = identity()
  const other = identity({ account: account({ accountRef: "acct_beta" }) })

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_id",
    conversationId: "conversation_id",
    threadId: "thread_alpha",
    identity: issuer,
  })

  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_id",
    conversationId: "conversation_id",
    identity: issuer,
  }))?.threadId, "thread_alpha", "the issuing account must still resume its own thread")

  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_id",
    conversationId: "conversation_id",
    identity: other,
  }), null, "another account must not resume a thread it did not issue")

  const lookup = await threadStore.lookupCodevalancheDesktopCodexThreadRecords({
    env,
    readText: io.readText,
    workspaceId: "workspace_id",
    conversationId: "conversation_id",
    identity: other,
  })
  assert.equal(lookup.stored.length, 1, "the other account still reads that a record exists")
  assert.equal(lookup.resumable, null)
  assert.equal(lookup.refusal, "identity_mismatch")
})

test("v2: a rotated credential never silently resumes the previous credential's thread", async () => {
  const { env, io } = await storeFixture("identity-rotation")
  const before = identity()
  const after = identity({ account: account({ credentialScope: "scope-alpha-2" }) })

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_rotate",
    conversationId: "conversation_rotate",
    threadId: "thread_before_rotation",
    identity: before,
  })

  const rotated = await threadStore.lookupCodevalancheDesktopCodexThreadRecords({
    env,
    readText: io.readText,
    workspaceId: "workspace_rotate",
    conversationId: "conversation_rotate",
    identity: after,
  })
  assert.equal(rotated.resumable, null, "a rotated credential must not resume")
  assert.equal(rotated.refusal, "identity_mismatch")
  assert.equal(
    deriveCodevalancheProviderConnection(before.account).connectionId,
    deriveCodevalancheProviderConnection(after.account).connectionId,
    "the rotation must stay the same account — only the credential fingerprint moves",
  )
  assert.equal(rotated.stored[0]?.binding?.connectionId, deriveCodevalancheProviderConnection(before.account).connectionId)

  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_rotate",
    conversationId: "conversation_rotate",
    identity: before,
  }))?.threadId, "thread_before_rotation", "the un-rotated credential keeps its own thread")
})

test("v2: changing model does not resume the previous model's thread", async () => {
  const { env, io } = await storeFixture("identity-model")
  const first = identity({ modelId: "gpt-5-codex" })
  const second = identity({ modelId: "gpt-5.1-codex-max" })

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_model",
    conversationId: "conversation_model",
    threadId: "thread_model_one",
    identity: first,
  })
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_model",
    conversationId: "conversation_model",
    identity: second,
  }), null, "model is part of the key")

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_model",
    conversationId: "conversation_model",
    threadId: "thread_model_two",
    identity: second,
  })
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_model",
    conversationId: "conversation_model",
    identity: first,
  }))?.threadId, "thread_model_one", "each model keeps its own thread")
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_model",
    conversationId: "conversation_model",
    identity: second,
  }))?.threadId, "thread_model_two")
})

test("v2: a thread issued under CODEX_HOME A is not restored under CODEX_HOME B", async () => {
  const { env, io } = await storeFixture("identity-codex-home")
  const homeA = identity({ codexHome: CODEX_HOME_A })
  const homeB = identity({ codexHome: CODEX_HOME_B })

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_home",
    conversationId: "conversation_home",
    threadId: "thread_home_a",
    identity: homeA,
  })

  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_home",
    conversationId: "conversation_home",
    identity: homeB,
  }), null, "the app-server fallback loop's second CODEX_HOME must not claim the first one's thread")

  assert.equal(await checkoutCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_home",
    conversationId: "conversation_home",
    threadId: "thread_home_a",
    identity: homeB,
  }), false, "a foreign CODEX_HOME must not be able to check out the thread either")

  const trailingSeparator = identity({ codexHome: `${CODEX_HOME_A}${path.sep}` })
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_home",
    conversationId: "conversation_home",
    identity: trailingSeparator,
  }))?.threadId, "thread_home_a", "the same directory spelled differently is the same CODEX_HOME")
})

test("v2: a legacy v1 record stays readable, is not resumable under a named identity, and is never back-filled", async () => {
  const { env, io, storePath } = await storeFixture("legacy-v1")
  const legacyDocument = `${JSON.stringify({
    format: "codevalanche.desktop.codex_threads.v1",
    records: [{
      workspaceId: "workspace_legacy",
      conversationId: "conversation_legacy",
      threadId: "thread_legacy",
      updatedAt: "2026-07-01T00:00:00.000Z",
    }],
  }, null, 2)}\n`
  await writeFile(storePath, legacyDocument, "utf8")

  const lookup = await threadStore.lookupCodevalancheDesktopCodexThreadRecords({
    env,
    readText: io.readText,
    workspaceId: "workspace_legacy",
    conversationId: "conversation_legacy",
    identity: identity(),
  })
  assert.equal(lookup.stored.length, 1, "a v1 document must remain readable")
  assert.equal(lookup.stored[0]?.threadId, "thread_legacy")
  assert.equal(lookup.stored[0]?.binding, null, "a v1 record carries no identity evidence")
  assert.equal(lookup.resumable, null, "a v1 record is not resumable under a named identity")
  assert.equal(lookup.refusal, "unbound_record")

  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_legacy",
    conversationId: "conversation_legacy",
    identity: identity(),
  }), null)
  assert.equal(
    await readFile(storePath, "utf8"),
    legacyDocument,
    "reading must not fabricate the evidence the record is missing",
  )

  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_legacy",
    conversationId: "conversation_legacy",
    identity: identity(),
    requireBoundIdentity: true,
  }), null)
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_legacy",
    conversationId: "conversation_legacy",
    requireBoundIdentity: true,
  }), null, "requireBoundIdentity closes the last unbound-to-unbound path")
})

test("v2: the next valid session writes v2 and invalidates the legacy record it supersedes", async () => {
  const { env, io, storePath } = await storeFixture("legacy-superseded")
  await writeFile(storePath, `${JSON.stringify({
    format: "codevalanche.desktop.codex_threads.v1",
    records: [{
      workspaceId: "workspace_supersede",
      conversationId: "conversation_supersede",
      threadId: "thread_legacy",
      updatedAt: "2026-07-01T00:00:00.000Z",
    }],
  }, null, 2)}\n`, "utf8")

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_supersede",
    conversationId: "conversation_supersede",
    threadId: "thread_bound",
    identity: identity(),
  })

  const document = JSON.parse(await readFile(storePath, "utf8")) as {
    format: string
    records: readonly { threadId: string, binding: unknown }[]
  }
  assert.equal(document.format, "codevalanche.desktop.codex_threads.v2")
  assert.equal(document.records.length, 1, "the superseded unbound record is invalidated, not kept beside the bound one")
  assert.equal(document.records[0]?.threadId, "thread_bound")
  assert.notEqual(document.records[0]?.binding, null)

  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_supersede",
    conversationId: "conversation_supersede",
  }), null, "no unbound reader can claim the bound record")
})

test("v2: a bound record survives a reload from disk with its identity and checkpoint intact", async () => {
  const { env, io, storePath } = await storeFixture("reload")
  const usageCheckpoint = {
    format: "codevalanche.codex_cli.usage_checkpoint.v1" as const,
    input_tokens: 4_000,
    cached_input_tokens: 1_000,
    cache_write_input_tokens: 500,
    output_tokens: 900,
    reasoning_output_tokens: 400,
  }
  const written = await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_reload",
    conversationId: "conversation_reload",
    threadId: "thread_reload",
    identity: identity(),
    usageCheckpoint,
    now: () => "2026-08-01T12:00:00.000Z",
  })
  assert.ok(written)

  // A restart reads the same bytes through a brand new reader.
  const reloaded = await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath) => readFile(filePath, "utf8"),
    workspaceId: "workspace_reload",
    conversationId: "conversation_reload",
    identity: identity(),
  })
  assert.deepEqual(reloaded, written)
  assert.deepEqual(reloaded, {
    workspaceId: "workspace_reload",
    conversationId: "conversation_reload",
    binding: threadStore.deriveCodevalancheDesktopCodexThreadBinding(identity()),
    threadId: "thread_reload",
    usageCheckpoint,
    updatedAt: "2026-08-01T12:00:00.000Z",
  })
  assert.equal(
    reloaded?.binding?.connectionId,
    deriveCodevalancheProviderConnection(account()).connectionId,
    "the connection id is consumed from the shared provider contract, not reinvented",
  )
  assert.match(JSON.parse(await readFile(storePath, "utf8")).records[0].binding.credentialFingerprint, /^[0-9a-f]{32}$/)
})

test("v2: two overlapping upserts for different identities both survive", async () => {
  const { env, storePath } = await storeFixture("concurrent-identities")
  const delayedRead = async (filePath: string) => {
    let snapshot: string | null = null
    try {
      snapshot = await readFile(filePath, "utf8")
    } catch {
      snapshot = null
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    if (snapshot === null) {
      const missing = new Error("missing") as NodeJS.ErrnoException
      missing.code = "ENOENT"
      throw missing
    }
    return snapshot
  }
  const writeText = (filePath: string, text: string) => writeFile(filePath, text, "utf8")
  const alpha = identity()
  const beta = identity({ account: account({ accountRef: "acct_beta", credentialScope: "scope-beta-1" }) })

  await Promise.all([
    upsertCodevalancheDesktopCodexThreadRecord({
      env,
      readText: delayedRead,
      writeText,
      workspaceId: "workspace_concurrent",
      conversationId: "conversation_concurrent",
      threadId: "thread_alpha",
      identity: alpha,
    }),
    upsertCodevalancheDesktopCodexThreadRecord({
      env,
      readText: delayedRead,
      writeText,
      workspaceId: "workspace_concurrent",
      conversationId: "conversation_concurrent",
      threadId: "thread_beta",
      identity: beta,
    }),
  ])

  const read = (who: ReturnType<typeof identity>) => readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: (filePath: string) => readFile(filePath, "utf8"),
    workspaceId: "workspace_concurrent",
    conversationId: "conversation_concurrent",
    identity: who,
  })
  assert.equal((await read(alpha))?.threadId, "thread_alpha")
  assert.equal((await read(beta))?.threadId, "thread_beta")
  assert.equal(JSON.parse(await readFile(storePath, "utf8")).records.length, 2, "neither write was lost")
})

test("v2: a usage checkpoint survives an identity-preserving upsert and stays with its own identity", async () => {
  const { env, io } = await storeFixture("checkpoint-identity")
  const usageCheckpoint = {
    format: "codevalanche.codex_cli.usage_checkpoint.v1" as const,
    input_tokens: 2_000,
    cached_input_tokens: 500,
    output_tokens: 300,
    reasoning_output_tokens: 100,
  }
  const alpha = identity()
  const beta = identity({ account: account({ accountRef: "acct_beta" }) })

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_checkpoint",
    conversationId: "conversation_checkpoint",
    threadId: "thread_alpha",
    identity: alpha,
    usageCheckpoint,
  })
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_checkpoint",
    conversationId: "conversation_checkpoint",
    threadId: "thread_alpha",
    identity: alpha,
  })
  assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_checkpoint",
    conversationId: "conversation_checkpoint",
    identity: alpha,
  }))?.usageCheckpoint, usageCheckpoint, "an id-only rewrite keeps the same thread's checkpoint")

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_checkpoint",
    conversationId: "conversation_checkpoint",
    threadId: "thread_beta",
    identity: beta,
  })
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_checkpoint",
    conversationId: "conversation_checkpoint",
    identity: beta,
  }))?.usageCheckpoint, undefined, "another identity never inherits a checkpoint it did not earn")
  assert.deepEqual((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_checkpoint",
    conversationId: "conversation_checkpoint",
    identity: alpha,
  }))?.usageCheckpoint, usageCheckpoint)
})

test("v2: delete removes exactly the intended record and nothing else", async () => {
  const { env, io } = await storeFixture("delete-scope")
  const alpha = identity()
  const beta = identity({ account: account({ accountRef: "acct_beta" }) })
  for (const [who, threadId] of [[alpha, "thread_alpha"], [beta, "thread_beta"]] as const) {
    await upsertCodevalancheDesktopCodexThreadRecord({
      env,
      ...io,
      workspaceId: "workspace_delete",
      conversationId: "conversation_delete",
      threadId,
      identity: who,
    })
  }
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_delete",
    conversationId: "conversation_other",
    threadId: "thread_other",
    identity: alpha,
  })

  assert.equal(await deleteCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_delete",
    conversationId: "conversation_delete",
    identity: alpha,
  }), true)
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_delete",
    conversationId: "conversation_delete",
    identity: alpha,
  }), null)
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_delete",
    conversationId: "conversation_delete",
    identity: beta,
  }))?.threadId, "thread_beta", "the other identity's record is untouched")
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_delete",
    conversationId: "conversation_other",
    identity: alpha,
  }))?.threadId, "thread_other", "the other conversation is untouched")

  assert.equal(await deleteCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_delete",
    conversationId: "conversation_delete",
  }), true, "an identity-less delete forgets the whole conversation")
  assert.equal((await threadStore.lookupCodevalancheDesktopCodexThreadRecords({
    env,
    readText: io.readText,
    workspaceId: "workspace_delete",
    conversationId: "conversation_delete",
  })).stored.length, 0)
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_delete",
    conversationId: "conversation_other",
    identity: alpha,
  }))?.threadId, "thread_other")
})

test("v2: no secret material reaches the serialised document", async () => {
  const { env, io, storePath } = await storeFixture("no-secrets")
  const secretHome = path.join(os.tmpdir(), "codevalanche-codex-secret-home-9f2b")
  const secretScope = "sk-proj-LIVE-REFRESH-TOKEN-DO-NOT-PERSIST"
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_secret",
    conversationId: "conversation_secret",
    threadId: "thread_secret",
    identity: {
      account: account({ accountRef: "user@example.com", credentialScope: secretScope }),
      modelId: "gpt-5-codex",
      codexHome: secretHome,
    },
  })

  const serialized = await readFile(storePath, "utf8")
  const persisted = JSON.parse(serialized) as { records: readonly { binding: Record<string, string> }[] }
  assert.equal(persisted.records.length, 1)
  assert.deepEqual(
    Object.keys(persisted.records[0]?.binding || {}).sort(),
    ["codexHomeId", "connectionId", "credentialFingerprint", "driverId", "modelId"],
    "the binding must carry identity evidence and nothing else",
  )
  for (const forbidden of [
    secretScope,
    "sk-proj",
    "access_token",
    "refresh_token",
    "auth.json",
    "user@example.com",
    secretHome,
    JSON.stringify(secretHome).slice(1, -1),
    path.basename(secretHome),
  ]) {
    assert.equal(serialized.includes(forbidden), false, `serialised store leaked ${forbidden}`)
  }
  assert.equal(/[A-Za-z]:[\\/]/.test(serialized), false, "no absolute Windows path may reach the store")
  assert.equal(/"[^"]*\/(?:home|Users|tmp|var|private|root)\//.test(serialized), false, "no absolute POSIX path may reach the store")

  const walk = (value: unknown, at: string): void => {
    if (Array.isArray(value)) { value.forEach((entry, index) => walk(entry, `${at}[${index}]`)); return }
    if (!value || typeof value !== "object") return
    for (const [key, entry] of Object.entries(value)) {
      assert.equal(
        /token|secret|password|apikey|api_key|credentialscope|authfile/i.test(key),
        false,
        `serialised store carries a forbidden key at ${at}.${key}`,
      )
      walk(entry, `${at}.${key}`)
    }
  }
  walk(JSON.parse(serialized), "$")
})

test("v2: a corrupt or forged document fails closed without an unhandled throw", async () => {
  const { env, io } = await storeFixture("corrupt-v2")
  const base = { env, workspaceId: "w", conversationId: "c" }
  const validBinding = threadStore.deriveCodevalancheDesktopCodexThreadBinding(identity())
  assert.ok(validBinding)
  const record = (binding: unknown) => ({
    workspaceId: "w",
    conversationId: "c",
    threadId: "t",
    updatedAt: "2026-08-01T00:00:00.000Z",
    binding,
  })

  for (const text of [
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v3", records: [] }),
    // A v1 document may never carry identity evidence: that would be a forged downgrade.
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v1", records: [record(validBinding)] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [record({ ...validBinding, connectionId: "" })] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [record({ ...validBinding, connectionId: "not-hex" })] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [record({ ...validBinding, credentialFingerprint: 42 })] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [record({ ...validBinding, codexHomeId: undefined })] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [record({ ...validBinding, modelId: "" })] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [record({ ...validBinding, driverId: "not-a-driver" })] }),
    JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [record("binding")] }),
  ]) {
    const pending = readCodevalancheDesktopCodexThreadRecord({ ...base, identity: identity(), async readText() { return text } })
    assert.ok(pending instanceof Promise, "a corrupt store must reject, never throw synchronously")
    await assert.rejects(pending, /codevalanche_desktop_codex_thread_store_invalid_format/)
  }

  const corrupt = async () => JSON.stringify({ format: "codevalanche.desktop.codex_threads.v99", records: [] })
  await assert.rejects(upsertCodevalancheDesktopCodexThreadRecord({
    env,
    readText: corrupt,
    writeText: io.writeText,
    workspaceId: "w",
    conversationId: "c",
    threadId: "t",
    identity: identity(),
  }))
  await assert.rejects(checkoutCodevalancheDesktopCodexThreadRecord({
    env,
    readText: corrupt,
    writeText: io.writeText,
    workspaceId: "w",
    conversationId: "c",
    threadId: "t",
    identity: identity(),
  }))
  await assert.rejects(deleteCodevalancheDesktopCodexThreadRecord({
    env,
    readText: corrupt,
    writeText: io.writeText,
    workspaceId: "w",
    conversationId: "c",
  }))
})

test("v2: a malformed identity is refused loudly instead of degrading to an unbound record", async () => {
  const { env, io } = await storeFixture("identity-malformed")
  for (const broken of [
    { account: account({ credentialScope: "   " }), modelId: "gpt-5-codex", codexHome: CODEX_HOME_A },
    { account: account(), modelId: "   ", codexHome: CODEX_HOME_A },
    { account: account(), modelId: "gpt-5-codex", codexHome: "relative/codex-home" },
    { account: account(), modelId: "gpt-5-codex", codexHome: "" },
    { account: { ...account(), driverId: "not-a-driver" }, modelId: "gpt-5-codex", codexHome: CODEX_HOME_A },
  ]) {
    assert.equal(threadStore.deriveCodevalancheDesktopCodexThreadBinding(broken as never), null)
    await assert.rejects(upsertCodevalancheDesktopCodexThreadRecord({
      env,
      ...io,
      workspaceId: "workspace_malformed",
      conversationId: "conversation_malformed",
      threadId: "thread_malformed",
      identity: broken as never,
    }), /codevalanche_desktop_codex_thread_store_invalid_identity/)
  }
  assert.equal((await threadStore.lookupCodevalancheDesktopCodexThreadRecords({
    env,
    readText: io.readText,
    workspaceId: "workspace_malformed",
    conversationId: "conversation_malformed",
  })).stored.length, 0, "a refused identity must leave nothing behind")
})

test("v2: an identity-less rewrite of the same thread preserves the binding it did not supply", async () => {
  const { env, io } = await storeFixture("binding-preserved")
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_preserve",
    conversationId: "conversation_preserve",
    threadId: "thread_preserve",
    identity: identity(),
  })

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_preserve",
    conversationId: "conversation_preserve",
    threadId: "thread_preserve",
  })
  assert.deepEqual(
    (await readCodevalancheDesktopCodexThreadRecord({
      env,
      readText: io.readText,
      workspaceId: "workspace_preserve",
      conversationId: "conversation_preserve",
      identity: identity(),
    }))?.binding,
    threadStore.deriveCodevalancheDesktopCodexThreadBinding(identity()),
    "preserving evidence the record already carries is not fabricating it",
  )

  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_preserve",
    conversationId: "conversation_preserve",
    threadId: "thread_different",
  })
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_preserve",
    conversationId: "conversation_preserve",
    identity: identity(),
  }), null, "a different thread id inherits nothing")
})

test("v2: restore re-persists a record with the exact binding it was read with", async () => {
  const { env, io } = await storeFixture("restore")
  const usageCheckpoint = {
    format: "codevalanche.codex_cli.usage_checkpoint.v1" as const,
    input_tokens: 700,
    cached_input_tokens: 100,
    output_tokens: 60,
    reasoning_output_tokens: 10,
  }
  const stored = await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_restore",
    conversationId: "conversation_restore",
    threadId: "thread_restore",
    identity: identity(),
    usageCheckpoint,
    now: () => "2026-08-02T09:00:00.000Z",
  })
  assert.ok(stored)

  // The app-server checks the mapping out before the turn, then restores it when
  // turn/start is authoritatively rejected.
  assert.equal(await checkoutCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_restore",
    conversationId: "conversation_restore",
    threadId: "thread_restore",
    identity: identity(),
  }), true)
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_restore",
    conversationId: "conversation_restore",
    identity: identity(),
  }), null)

  assert.equal(await threadStore.restoreCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    record: stored,
  }), true)
  assert.deepEqual(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_restore",
    conversationId: "conversation_restore",
    identity: identity(),
  }), stored, "restore is byte-faithful, including the binding and the checkpoint")
})

test("v2: an aborted mutation leaves a bound record and its store consistent", async () => {
  const { env, io, storePath } = await storeFixture("abort-bound")
  await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_abort_bound",
    conversationId: "conversation_abort_bound",
    threadId: "thread_prior",
    identity: identity(),
  })
  const priorBytes = await readFile(storePath, "utf8")

  const controller = new AbortController()
  let releaseTempWrite!: () => void
  const tempWriteBlocked = new Promise<void>((resolve) => { releaseTempWrite = resolve })
  let tempWritten!: () => void
  const tempWriteComplete = new Promise<void>((resolve) => { tempWritten = resolve })
  let renameCalls = 0
  let tempPath = ""
  const mutation = upsertCodevalancheDesktopCodexThreadRecord({
    env,
    signal: controller.signal,
    readText: io.readText,
    async writeText(filePath: string, text: string) {
      await writeFile(filePath, text, "utf8")
      tempPath = filePath
      tempWritten()
      await tempWriteBlocked
      throw new Error("temp write failed after cancel")
    },
    async renameFile() { renameCalls += 1 },
    removeFile: (filePath: string) => import("node:fs/promises").then(({ unlink }) => unlink(filePath)),
    workspaceId: "workspace_abort_bound",
    conversationId: "conversation_abort_bound",
    threadId: "thread_late",
    identity: identity({ account: account({ accountRef: "acct_beta" }) }),
  })
  await tempWriteComplete
  controller.abort("codevalanche_desktop_cancelled_by_user")
  releaseTempWrite()

  await assert.rejects(mutation, { name: "AbortError", code: "ABORT_ERR" })
  assert.equal(renameCalls, 0)
  assert.equal(await readFile(storePath, "utf8"), priorBytes)
  assert.equal((await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_abort_bound",
    conversationId: "conversation_abort_bound",
    identity: identity(),
  }))?.threadId, "thread_prior")
  assert.equal(await readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: io.readText,
    workspaceId: "workspace_abort_bound",
    conversationId: "conversation_abort_bound",
    identity: identity({ account: account({ accountRef: "acct_beta" }) }),
  }), null, "the aborted identity never became resumable")
  await assert.rejects(readFile(tempPath, "utf8"))

  // The store still serialises the next mutation after an abort.
  assert.equal((await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...io,
    workspaceId: "workspace_abort_bound",
    conversationId: "conversation_abort_bound",
    threadId: "thread_after_abort",
    identity: identity(),
  }))?.threadId, "thread_after_abort")
})
