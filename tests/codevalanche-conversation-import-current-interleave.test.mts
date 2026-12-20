import "./_helpers/codevalancheTestSandboxIsolate.mts"
import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import * as childProcess from "node:child_process"
import os from "node:os"
import path from "node:path"
import test, { mock } from "node:test"

import type { ConversationImportSourceAdapter, ExternalConversation } from "../lib/desktop/conversation-import/conversationImportTypes.ts"

const root = await fs.mkdtemp(path.join(os.tmpdir(), "cv-import-interleave-"))
const kernelPort = path.join(root, "synthetic-kernel-port")
await fs.writeFile(kernelPort, "Synthetic RPC port; never executed.")
process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH = kernelPort
process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
process.env.NODE_ENV="test"
process.env.CODEVALANCHE_IDENTITY_ADAPTER="local-dev"
process.env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH="0"
const fixtureEnvironment: Record<string,string> = { NODE_ENV:"test", CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:kernelPort, CODEVALANCHE_WORKSPACE_GIT_INIT:"0" }
mock.module("../lib/config/environment.ts",{exports:{getEnvironment:()=>fixtureEnvironment,validateEnvironment:()=>fixtureEnvironment,
  environmentSchema:{parse:()=>fixtureEnvironment,safeParse:()=>({success:true,data:fixtureEnvironment})}}})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

type ReadGate = { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred>; captured?: { file: string; bytes: string } }
let nextMessageHeadRead: ReadGate | null = null
let nextManifestRead: { file: string; gate: ReadGate } | null = null
let armManifestAfterHead: { workspaceRoot: string; gate: ReadGate } | null = null
const originalReadFile = fs.readFile.bind(fs)
// Only the OS read boundary is intercepted. The real reader receives the exact
// HEAD bytes it opened before the local message commits, then replays that HEAD.
async function interceptedReadFile(...args: Parameters<typeof fs.readFile>) {
  const result = await originalReadFile(...args)
  const file = String(args[0]).replace(/\\/g, "/")
  if (nextManifestRead?.file === file) {
    const gate = nextManifestRead.gate
    nextManifestRead = null
    gate.entered.resolve()
    await gate.release.promise
  }
  if (nextMessageHeadRead && file.includes("/conversation-messages-v2/") && file.endsWith("/HEAD.json")) {
    const gate = nextMessageHeadRead
    nextMessageHeadRead = null
    gate.captured={file:String(args[0]),bytes:String(result)}
    gate.entered.resolve()
    await gate.release.promise
  }
  return result
}
const fileBoundary = { ...fs, readFile: interceptedReadFile }
mock.module("node:fs/promises", { exports: { ...fileBoundary, default: fileBoundary } })

const refuseProcess = () => { throw new Error("This fixture never executes an external process.") }
const processBoundary = { ...childProcess, spawn: refuseProcess, spawnSync: refuseProcess,
  exec: refuseProcess, execSync: refuseProcess, execFile: refuseProcess, execFileSync: refuseProcess, fork: refuseProcess }
mock.module("node:child_process", { exports: { ...processBoundary, default: processBoundary } })

// Native executables are forbidden in this hunt. Preserve the RPC publication
// contract at the lowest boundary; workspace/message/import logic remains real.
let publications = 0
const nativeLockPaths = new Map<string, string>()
const nativeLeases = new Map<string, string>()
let nextLease = 0
const unsupportedNativeCall = async () => { throw new Error("Unexpected synthetic native RPC.") }
mock.module("../lib/desktop/codevalancheNativeKernelHostPool.ts", { exports: {
  CodevalancheKernelHostPoolError: class extends Error {},
  requestFromKernelHost: async (input: {
    executablePath: string; capabilities: string[]; assertBeforeSend?: () => void;
    request: { type: string; path: string; root?: string; content: string; encoding: "utf8" | "base64"; leaseId?: string };
  }) => {
    assert.equal(input.executablePath, kernelPort)
    assert.deepEqual(input.capabilities, ["workspace_write"])
    if (input.request.type === "fsSweepAtomicTemps") {
      const relative = path.relative(root, path.resolve(input.request.root!))
      assert.ok(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      // Each fixture starts fresh and synthetic publications always rename or
      // fail before return, so there is no abandoned native .tmp to sweep.
      return { result: "atomicTempsSwept", removedPaths: [] }
    }
    if (input.request.type === "fsLockRelease" || input.request.type === "fsLockHeartbeat") {
      const lease = input.request.leaseId!
      const heldPath = nativeLeases.get(lease)
      assert.ok(heldPath, "only a held synthetic lease may be released or renewed")
      assert.equal(nativeLockPaths.get(heldPath), lease)
      if (input.request.type === "fsLockRelease") {
        nativeLeases.delete(lease)
        nativeLockPaths.delete(heldPath)
        return { result: "lockReleased", leaseId: lease }
      }
      return { result: "lockHeartbeat", leaseId: lease }
    }
    assert.ok(input.request.type === "fsWriteAtomic" || input.request.type === "fsLockTryAcquire",
      `Unexpected synthetic native request: ${JSON.stringify(input.request)}`)
    const target = path.resolve(input.request.path)
    const relative = path.relative(root, target)
    assert.ok(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), target)
    if (input.request.type === "fsLockTryAcquire") {
      if (nativeLockPaths.has(target)) return { result: "lockBusy" }
      const leaseId = `fixture-lease-${++nextLease}`
      nativeLockPaths.set(target, leaseId)
      nativeLeases.set(leaseId, target)
      return { result: "lockAcquired", leaseId }
    }
    assert.equal(input.request.type, "fsWriteAtomic")
    input.assertBeforeSend?.()
    const bytes = Buffer.from(input.request.content, input.request.encoding)
    await fs.mkdir(path.dirname(target), { recursive: true })
    const temporary = `${target}.synthetic-${++publications}`
    await fs.writeFile(temporary, bytes)
    await fs.rename(temporary, target)
    const normalized = target.replace(/\\/g, "/")
    if (armManifestAfterHead && normalized.includes("/conversation-messages-v2/") && normalized.endsWith("/HEAD.json")) {
      const { workspaceRoot, gate } = armManifestAfterHead
      armManifestAfterHead = null
      nextManifestRead = { file: path.join(workspaceRoot, ".creator/workspace.json").replace(/\\/g, "/"), gate }
    }
    return { result: "atomicWritten", bytes: bytes.length }
  },
  concurrentBatchFromKernelHost: unsupportedNativeCall,
  kernelHostIsRunning: () => false,
  inspectKernelHost: () => null,
  disposeAllKernelHosts: async () => {},
  commitLocalPrefixCacheFromKernelHost: unsupportedNativeCall,
  withCodevalancheKernelHostConnectorForTest: unsupportedNativeCall,
} })

const { runConversationImport, forceSyncImportedConversation, conversationHasLocalMessages } =
  await import("../compat/motor-node/conversation-import/conversationImportEngine.mts")
const { loadConversationImportState } = await import("../lib/desktop/conversation-import/conversationImportStateStore.ts")
const { appendWorkspaceConversationMessages, listWorkspaceConversationMessages, openWorkspaceConversationMessagesVersioned } =
  await import("../lib/codevalanche/workspace/workspaceConversationMessages.ts")
const { getCodevalancheWorkspace } = await import("../lib/codevalanche/workspace/workspaceStore.ts")

function upstream(extra = false, count = extra ? 2 : 1): ExternalConversation {
  const messages: ExternalConversation["messages"] = [{ externalId: "message-1", role: "user", text: "original upstream prompt", createdAt: "2026-10-23T08:00:00.000Z" }]
  for (let index = 1; index < count; index += 1) messages.push({ externalId: `message-${index + 1}`, role: index % 2 ? "assistant" : "user",
    text: index === count - 1 ? "upstream branch continuation" : `upstream message ${index}`,
    createdAt: new Date(Date.UTC(2026, 9, 23, 8, index)).toISOString() })
  return { sourceId: "claude-code", externalId: "external-session", title: "Imported session", projectDir: null,
    createdAt: messages[0].createdAt, updatedAt: messages.at(-1)!.createdAt, messages, sourcePath: null }
}

async function fixture(label: string) {
  const directory = path.join(root, label)
  process.env.CODEVALANCHE_WORKSPACE_ROOT = path.join(directory, "workspaces")
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = path.join(directory, "user-data")
  fixtureEnvironment.CODEVALANCHE_WORKSPACE_ROOT=process.env.CODEVALANCHE_WORKSPACE_ROOT
  fixtureEnvironment.CODEVALANCHE_DESKTOP_USER_DATA_DIR=process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  let source = upstream()
  const adapter: ConversationImportSourceAdapter = {
    sourceId: "claude-code", label: "Claude Code",
    detect: async () => ({ sourceId: "claude-code", label: "Claude Code", installed: true, available: true,
      unavailableReason: null, conversationCount: 1, storagePath: null }),
    listConversations: async () => [source], findConversationById: async () => source, watchPaths: () => [],
  }
  const initial = await runConversationImport({ adapters: [adapter], mode: "manual" })
  assert.equal(initial[0].error, null, "fixture import must succeed through the real workspace/message stores")
  const record = (await loadConversationImportState()).conversations["claude-code:external-session"]
  assert.ok(record)
  const workspaceRoot = (await getCodevalancheWorkspace(record.workspaceId)).rootDir
  source = upstream(true)
  async function localTurn() {
    await appendWorkspaceConversationMessages({ workspaceId: record.workspaceId, conversationId: record.conversationId,
      messages: [{ id: "local-follow-up", conversationId: record.conversationId, role: "user", title: "You",
        body: "my local branch", createdAt: "2026-10-23T08:02:00.000Z" }] })
  }
  async function sync(mode: "force" | "background") {
    if (mode === "force") return forceSyncImportedConversation({ workspaceId: record.workspaceId,
      conversationId: record.conversationId, adapters: [adapter] })
    return runConversationImport({ adapters: [adapter], mode: "autosync" })
  }
  async function localMessages() {
    return listWorkspaceConversationMessages({ workspaceId: record.workspaceId, conversationId: record.conversationId })
  }
  return { record, workspaceRoot, localTurn, sync, localMessages,
    setUpstreamCount: (count: number) => { source = upstream(true, count) } }
}

async function waitAtGate(gate: ReadGate) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([gate.entered.promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The controlled I/O boundary was not reached.")), 5_000)
    })])
  } finally { clearTimeout(timer) }
}

function conditionalMessage(state: Awaited<ReturnType<typeof fixture>>, expectedVersion: string) {
  return { workspaceId: state.record.workspaceId, conversationId: state.record.conversationId, expectedVersion,
    messages: [{ id: "imported-conditional-probe", conversationId: state.record.conversationId, role: "assistant" as const,
      title: "Assistant turn", body: "conditional append must not stage", createdAt: "2026-10-23T08:03:00.000Z" }] }
}

function versionConflict(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "conversation_message_store_version_conflict"
}

let healthyControls=0
for(const mode of ["force","background"] as const){
  test(`${mode}: an already-local mirror forks through the current real caller`,async()=>{
    const state=await fixture(`${mode}-healthy-current`)
    await state.localTurn()
    assert.equal(await conversationHasLocalMessages({workspaceId:state.record.workspaceId,conversationId:state.record.conversationId}),true)
    await state.sync(mode)
    assert.deepEqual((await state.localMessages()).map(message=>message.body),["original upstream prompt","my local branch"])
    const after=(await loadConversationImportState()).conversations["claude-code:external-session"]
    assert.notEqual(after.conversationId,state.record.conversationId)
    assert.equal(after.generation,2)
    healthyControls++
  })
}
for(const mode of ["force","background"] as const){
  test(`${mode}: a local append fully committed after the import HEAD read must claim the branch`, async t => {
    assert.equal(healthyControls,2,"both current divergence controls must pass before racing import")
    const state=await fixture(`${mode}-current-interleave`)
    await t.test("the committed append wins after the captured HEAD", { timeout: 15_000 }, async () => {
      const gate:ReadGate={entered:deferred(),release:deferred()}
      nextMessageHeadRead=gate
      const importing=state.sync(mode)
      try{
        await waitAtGate(gate)
        assert.ok(gate.captured,"the interleave must follow an actual HEAD byte read")
        const captured=JSON.parse(gate.captured.bytes)
        await state.localTurn()
        assert.equal((await state.localMessages()).some(message=>message.body==="my local branch"),true,"the local transaction is committed before import resumes")
        const committed=JSON.parse(await originalReadFile(gate.captured.file,"utf8"))
        assert.ok(committed.revision>captured.revision,"the complete local append must advance durable HEAD")
        gate.release.resolve()
        await importing
        const messages=await state.localMessages()
        const after=(await loadConversationImportState()).conversations["claude-code:external-session"]
        console.log(JSON.stringify({mode,capturedHead:{storeId:captured.storeId,revision:captured.revision,batchId:captured.batchId},localCommittedHead:{storeId:committed.storeId,revision:committed.revision,batchId:committed.batchId},localTranscript:messages.map(message=>message.body),originConversation:state.record.conversationId,resultConversation:after.conversationId,generation:after.generation}))
        assert.equal(messages.some(message=>message.body==="my local branch"),true)
        assert.equal(messages.some(message=>message.body==="upstream branch continuation"),false,"upstream may not merge into the fully committed local branch")
        assert.notEqual(after.conversationId,state.record.conversationId)
        assert.equal(after.generation,2)
      }finally{nextMessageHeadRead=null;gate.release.resolve();await importing.catch(()=>{})}
    })
  })
}
test.after(async()=>{
  assert.equal(nativeLeases.size,0,"synthetic publication leases must be released")
  await fs.rm(root,{recursive:true,force:true})
})

