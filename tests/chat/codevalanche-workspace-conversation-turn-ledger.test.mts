import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import {
  CodevalancheConversationTurnLedgerError,
  buildCodevalancheConversationTurnHashes,
  hashCodevalancheConversationTurnValue,
  isCodevalancheConversationAcceptedTurnModelAuthored,
  type CodevalancheConversationTurnExecutedMetadata,
  type CodevalancheConversationTurnIdentity,
} from "../../lib/codevalanche/workspace/conversationTurnLedgerContract.ts"
import { writeCodevalancheConversationTurnBufferAll } from "../../lib/codevalanche/workspace/conversationTurnLedgerIo.ts"
import { acquireCodevalancheConversationTurnLedgerLease } from "../../lib/codevalanche/workspace/conversationTurnLedgerLease.ts"
import { createServerConversationTurnLedger } from "../../lib/codevalanche/workspace/conversationTurnLedger.ts"

const IDENTITY: CodevalancheConversationTurnIdentity = {
  tenantId: "tenant-a",
  workspaceId: "workspace-a",
  conversationId: "conversation-a",
}

test("server-owned ledger chains checksums, captures CAS internally, and persists private files", async (context) => {
  const rootDir = temporaryRoot(context)
  const ledger = createServerConversationTurnLedger({ rootDir, identity: IDENTITY })
  const initialized = await ledger.initialize()
  assert.equal(initialized.journalRevision, 1)
  assert.equal(initialized.headWatermark, null)

  const reserved = await ledger.reserve({ driverRunId: "driver-1", turnKey: "turn-1" })
  assert.equal(reserved.state, "reserved")
  if (reserved.state !== "reserved") throw new Error("expected reservation")
  assert.deepEqual({
    baseRevision: reserved.handle.baseRevision,
    baseDigest: reserved.handle.baseDigest,
    baseWatermark: reserved.handle.baseWatermark,
  }, { baseRevision: 0, baseDigest: null, baseWatermark: null })

  const forged = { ...reserved.handle, baseRevision: 1 }
  await rejectsWithCode(
    ledger.accept({ handle: forged, ...acceptPayload("claude:sonnet", "claude", { runId: "run-1" }) }),
    "reservation_conflict",
  )
  const accepted = await ledger.accept({
    handle: reserved.handle,
    ...acceptPayload("claude:sonnet", "claude", {
      runId: "run-1",
      providerOpaqueReference: { kind: "session_candidate", opaque: "opaque-1" },
    }),
  })
  assert.equal(accepted.state, "accepted")
  assert.match(accepted.turn.watermark, /^ctv1:3:[a-f0-9]{64}$/)
  assert.equal(accepted.turn.providerOpaqueReference?.opaque, "opaque-1")
  assert.equal(isCodevalancheConversationAcceptedTurnModelAuthored(accepted.turn), true)

  const lines = fs.readFileSync(ledger.ledgerFile, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(lines.map((line) => line.type), ["initialized", "reserved", "accepted"])
  assert.equal(lines[0].prevDigest, null)
  assert.equal(lines[1].prevDigest, lines[0].digest)
  assert.equal(lines[2].prevDigest, lines[1].digest)
  assert.equal(lines.every((line) => line.identity.conversationId === IDENTITY.conversationId), true)
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(ledger.ledgerFile).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.dirname(ledger.ledgerFile)).mode & 0o777, 0o700)
  }
})

test("duplicate reservation and terminal replay are idempotent while conflicting bindings fail closed", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  const first = await ledger.reserve({ driverRunId: "driver-replay", turnKey: "turn-replay" })
  assert.equal(first.state, "reserved")
  if (first.state !== "reserved") throw new Error("expected reservation")
  const duplicate = await ledger.reserve({ driverRunId: "driver-replay", turnKey: "turn-replay" })
  assert.equal(duplicate.state, "replayed")
  if (duplicate.state !== "replayed") throw new Error("expected replay")
  assert.deepEqual(duplicate.handle, first.handle)

  const payload = acceptPayload("claude:sonnet", "claude", { runId: "run-replay" })
  await rejectsWithCode(
    ledger.accept({
      handle: first.handle,
      ...payload,
      hashes: { ...payload.hashes, assistantMessageHash: hashCodevalancheConversationTurnValue("mismatch") },
    }),
    "invalid_input",
  )
  await rejectsWithCode(
    ledger.accept({
      handle: first.handle,
      ...payload,
      replayFacts: [{ ...payload.replayFacts[0]!, content: "tampered fact content" }],
    }),
    "invalid_input",
  )
  assert.equal((await ledger.readSnapshot()).journalRevision, 2, "invalid content must not append anything")
  const accepted = await ledger.accept({ handle: first.handle, ...payload })
  const replayed = await ledger.accept({ handle: duplicate.handle, ...payload })
  assert.equal(replayed.state, "replayed")
  assert.equal(replayed.turn.watermark, accepted.turn.watermark)
  await rejectsWithCode(
    ledger.accept({
      handle: first.handle,
      ...acceptPayload("claude:sonnet", "claude", { runId: "run-replay", assistantBody: "different" }),
    }),
    "reservation_conflict",
  )

  const terminalReserve = await ledger.reserve({ driverRunId: "driver-replay", turnKey: "turn-replay" })
  assert.equal(terminalReserve.state, "accepted")
  await rejectsWithCode(
    ledger.reserve({ driverRunId: "driver-replay", turnKey: "different-turn" }),
    "reservation_conflict",
  )

  const otherIdentity = createServerConversationTurnLedger({
    rootDir: path.dirname(path.dirname(ledger.ledgerFile)),
    identity: { ...IDENTITY, conversationId: "conversation-b" },
  })
  await rejectsWithCode(
    otherIdentity.accept({ handle: first.handle, ...payload }),
    "reservation_conflict",
  )
})

test("atomic replay removes a torn UTF-8 tail without losing the last committed turn", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  const accepted = await acceptTurn(ledger, "driver-torn", "run-torn", "claude:sonnet", "claude")
  fs.appendFileSync(ledger.ledgerFile, Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xf0, 0x9f]))

  const recovered = await ledger.readSnapshot()
  assert.equal(recovered.repairedTornTail, true)
  assert.equal(recovered.acceptedTurns.length, 1)
  assert.equal(recovered.acceptedTurns[0]?.watermark, accepted.watermark)
  assert.equal(fs.readFileSync(ledger.ledgerFile).at(-1), 0x0a)
  assert.equal((await ledger.readSnapshot()).repairedTornTail, false)
})

test("a complete final journal record survives a missing trailing newline (WC-0100)", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  const accepted = await acceptTurn(
    ledger,
    "driver-complete-tail",
    "run-complete-tail",
    "claude:sonnet",
    "claude",
  )
  const bytes = fs.readFileSync(ledger.ledgerFile)
  assert.equal(bytes.at(-1), 0x0a)
  fs.writeFileSync(ledger.ledgerFile, bytes.subarray(0, bytes.byteLength - 1))

  const recovered = await ledger.readSnapshot()
  assert.equal(recovered.acceptedTurns.length, 1)
  assert.equal(recovered.acceptedTurns[0]?.watermark, accepted.watermark)
  assert.equal(fs.readFileSync(ledger.ledgerFile).at(-1), 0x0a)
})

test("a trimmed journal reports an explicit unsupported operation (WC-0105)", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  await acceptTurn(ledger, "driver-trimmed", "run-trimmed", "claude:sonnet", "claude")
  const lines = fs.readFileSync(ledger.ledgerFile, "utf8").split("\n")
  fs.writeFileSync(ledger.ledgerFile, `${lines.slice(1).filter(Boolean).join("\n")}\n`, "utf8")

  await assert.rejects(
    ledger.readSnapshot(),
    (error) =>
      error instanceof CodevalancheConversationTurnLedgerError &&
      error.code === "ledger_corrupt" &&
      /ledger_trim_unsupported:2/.test(error.message),
  )
})

test("checksum tampering is rejected instead of being treated as a recoverable tail", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  await acceptTurn(ledger, "driver-checksum", "run-checksum", "zai:glm-5.2", "zai")
  const lines = fs.readFileSync(ledger.ledgerFile, "utf8").trim().split("\n")
  const reserved = JSON.parse(lines[1]!)
  reserved.turnKey = "tampered-turn"
  lines[1] = JSON.stringify(reserved)
  fs.writeFileSync(ledger.ledgerFile, `${lines.join("\n")}\n`, "utf8")
  await rejectsWithCode(ledger.readSnapshot(), "ledger_corrupt")
})

test("two processes serialize one reservation and never steal an expired reservation from a live PID", {
  timeout: 20_000,
}, async (context) => {
  const rootDir = temporaryRoot(context)
  const releasePath = path.join(rootDir, "release")
  const worker = spawnHoldingWorker(rootDir, releasePath, "driver-child", "turn-child", 20)
  context.after(() => {
    if (!workerExited(worker)) worker.child.kill()
  })
  await waitForWorker(worker, "READY")
  await delay(80)

  const ledger = createServerConversationTurnLedger({ rootDir, identity: IDENTITY, reservationTtlMs: 20 })
  const contender = await ledger.reserve({ driverRunId: "driver-parent", turnKey: "turn-parent" })
  assert.equal(contender.state, "busy", "a demonstrably-live owner must fence stale-time takeover")
  if (contender.state !== "busy") throw new Error("expected busy")
  assert.equal(contender.driverRunId, "driver-child")
  assert.equal(contender.turnKey, "turn-child")

  worker.child.kill("SIGKILL")
  await waitForExit(worker)
  const recovered = await ledger.reserve({ driverRunId: "driver-child", turnKey: "turn-child" })
  assert.equal(recovered.state, "recovered", "the exact crashed turn must replay with a new process owner")
  if (recovered.state !== "recovered") throw new Error("expected recovery")
  assert.equal((await ledger.abort({ handle: recovered.handle })).state, "aborted")
})

test("operation lock itself cannot be stale-stolen while its local PID is alive", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  await ledger.initialize()
  const firstHolder = { compromised: false }
  const firstRelease = await acquireCodevalancheConversationTurnLedgerLease({
    ledgerFile: ledger.ledgerFile,
    identityHash: ledger.identityHash,
    staleMs: 10,
    holder: firstHolder,
  })
  assert.ok(firstRelease)
  await delay(30)
  const secondRelease = await acquireCodevalancheConversationTurnLedgerLease({
    ledgerFile: ledger.ledgerFile,
    identityHash: ledger.identityHash,
    staleMs: 10,
    holder: { compromised: false },
  })
  assert.equal(secondRelease, null)
  await firstRelease?.()
})

test("branch initialization verifies an exact historical source anchor and preserves it as ancestry", async (context) => {
  const rootDir = temporaryRoot(context)
  const source = createServerConversationTurnLedger({ rootDir, identity: IDENTITY })
  const sourceFirst = await acceptTurn(source, "driver-source-1", "run-source-1", "claude:sonnet", "claude")
  const sourceSecond = await acceptTurn(source, "driver-source-2", "run-source-2", "zai:glm-5.2", "zai")
  const targetIdentity = { ...IDENTITY, conversationId: "conversation-branch" }
  const target = createServerConversationTurnLedger({ rootDir, identity: targetIdentity })
  const anchor = { sourceIdentity: IDENTITY, sourceWatermark: sourceFirst.watermark }
  const initialized = await target.initialize({ branchAnchor: anchor })
  assert.deepEqual(initialized.branchAnchor, anchor)
  assert.equal(initialized.headWatermark, sourceFirst.watermark)

  const targetTurn = await acceptTurn(target, "driver-target", "run-target", "claude:sonnet", "claude")
  assert.equal(targetTurn.parentWatermark, sourceFirst.watermark)
  assert.deepEqual((await target.queryDelta({ afterWatermark: sourceFirst.watermark })).turns, [targetTurn])
  await rejectsWithCode(
    target.initialize({
      branchAnchor: { sourceIdentity: IDENTITY, sourceWatermark: sourceSecond.watermark },
    }),
    "branch_anchor_conflict",
  )

  const invalidTarget = createServerConversationTurnLedger({
    rootDir,
    identity: { ...IDENTITY, conversationId: "invalid-branch" },
  })
  await rejectsWithCode(
    invalidTarget.initialize({
      branchAnchor: {
        sourceIdentity: { ...IDENTITY, conversationId: "wrong-source" },
        sourceWatermark: sourceFirst.watermark,
      },
    }),
    "branch_anchor_not_found",
  )
})

test("Claude to GLM to Claude delta query retains canonical ancestry across model switches", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  const claudeOne = await acceptTurn(ledger, "driver-c1", "run-c1", "claude:sonnet", "claude")
  const glm = await acceptTurn(ledger, "driver-g", "run-g", "zai:glm-5.2", "zai", {
    userBody: "Compară exact căile și păstrează diacriticele: ș, ț, ă, î, â. 🧭",
    assistantBody: "Răspuns canonic: fișierele există. ✅\nA doua linie rămâne exactă.",
  })
  const claudeTwo = await acceptTurn(ledger, "driver-c2", "run-c2", "claude:sonnet", "claude")

  const delta = await ledger.queryDelta({ afterWatermark: claudeOne.watermark })
  assert.equal(delta.fromWatermark, claudeOne.watermark)
  assert.equal(delta.toWatermark, claudeTwo.watermark)
  assert.deepEqual(delta.turns.map((turn) => turn.executed.executedModelId), ["zai:glm-5.2", "claude:sonnet"])
  assert.deepEqual(delta.turns.map((turn) => turn.parentWatermark), [claudeOne.watermark, glm.watermark])
  assert.equal(delta.turns[0]?.userMessage.body, "Compară exact căile și păstrează diacriticele: ș, ț, ă, î, â. 🧭")
  assert.equal(delta.turns[0]?.assistantMessage.body, "Răspuns canonic: fișierele există. ✅\nA doua linie rămâne exactă.")
  await rejectsWithCode(
    ledger.queryDelta({ afterWatermark: `ctv1:999:${"a".repeat(64)}` }),
    "watermark_not_ancestor",
  )
})

test("fallback and failed outputs remain canonical history but are not session-commit eligible", async (context) => {
  const ledger = createServerConversationTurnLedger({ rootDir: temporaryRoot(context), identity: IDENTITY })
  const fallback = await acceptTurn(ledger, "driver-fallback", "run-fallback", "claude:sonnet", "claude", {
    fallbackUsed: true,
    responseContract: { status: "fallback", invocationCount: 2, issue: "schema mismatch" },
    assistantBody: "Visible fallback body retained for conversation history.",
  })
  const failed = await acceptTurn(ledger, "driver-failed", "run-failed", "claude:sonnet", "claude", {
    terminalStatus: "failed",
    responseContract: null,
    assistantBody: "Visible failure body retained for conversation history.",
  })
  assert.equal(isCodevalancheConversationAcceptedTurnModelAuthored(fallback), false)
  assert.equal(isCodevalancheConversationAcceptedTurnModelAuthored(failed), false)
  assert.deepEqual((await ledger.readSnapshot()).acceptedTurns.map((turn) => turn.executed.terminalStatus), [
    "completed",
    "failed",
  ])
})

test("write-all primitive handles short writes and rejects zero progress", (context) => {
  const rootDir = temporaryRoot(context)
  const file = path.join(rootDir, "short-write.bin")
  const fd = fs.openSync(file, "w")
  try {
    writeCodevalancheConversationTurnBufferAll(fd, Buffer.from("abcdef", "utf8"), (target, buffer, offset, length) =>
      fs.writeSync(target, buffer, offset, Math.min(2, length)))
  } finally {
    fs.closeSync(fd)
  }
  assert.equal(fs.readFileSync(file, "utf8"), "abcdef")
  const invalidFd = fs.openSync(path.join(rootDir, "invalid.bin"), "w")
  try {
    assert.throws(() => writeCodevalancheConversationTurnBufferAll(
      invalidFd,
      Buffer.from("x"),
      () => 0,
    ), /no valid forward progress/)
  } finally {
    fs.closeSync(invalidFd)
  }
})

type Ledger = ReturnType<typeof createServerConversationTurnLedger>

async function acceptTurn(
  ledger: Ledger,
  driverRunId: string,
  runId: string,
  modelId: string,
  providerId: string,
  options?: Omit<AcceptPayloadOptions, "runId">,
) {
  const reserved = await ledger.reserve({ driverRunId, turnKey: `turn:${runId}` })
  assert.equal(reserved.state, "reserved")
  if (reserved.state !== "reserved") throw new Error("expected fresh reservation")
  return (await ledger.accept({
    handle: reserved.handle,
    ...acceptPayload(modelId, providerId, { runId, ...options }),
  })).turn
}

type AcceptPayloadOptions = {
  runId: string
  userBody?: string
  assistantBody?: string
  providerOpaqueReference?: { kind: string; opaque: string }
  fallbackUsed?: boolean
  terminalStatus?: CodevalancheConversationTurnExecutedMetadata["terminalStatus"]
  responseContract?: CodevalancheConversationTurnExecutedMetadata["responseContract"]
}

function acceptPayload(
  modelId: string,
  providerId: string,
  options: AcceptPayloadOptions,
) {
  const userMessage = {
    id: `user-${options.runId}`,
    body: options.userBody ?? `User request for ${modelId}`,
    createdAt: "2026-07-13T09:59:59.000Z",
  }
  const assistantMessage = {
    id: `assistant-${options.runId}`,
    body: options.assistantBody ?? `Canonical answer from ${modelId}`,
    createdAt: "2026-07-13T10:00:01.000Z",
  }
  const replayFacts = [{
    kind: "context" as const,
    source: "workspace_context",
    content: `Context for ${options.runId}`,
    contentHash: hashCodevalancheConversationTurnValue(`Context for ${options.runId}`),
  }]
  const hashes = buildCodevalancheConversationTurnHashes({ userMessage, assistantMessage, replayFacts })
  const executed: CodevalancheConversationTurnExecutedMetadata = {
    providerId,
    selectedModelId: modelId,
    executedModelId: modelId,
    reasoningEffort: "high",
    requestedMode: "chat",
    resolvedMode: "chat",
    startedAt: "2026-07-13T10:00:00.000Z",
    completedAt: "2026-07-13T10:00:01.000Z",
    terminalStatus: options.terminalStatus ?? "completed",
    fallbackUsed: options.fallbackUsed ?? false,
    responseContract: options.responseContract === undefined
      ? { status: "valid", invocationCount: 1, issue: null }
      : options.responseContract,
  }
  return {
    runId: options.runId,
    userMessage,
    assistantMessage,
    replayFacts,
    hashes,
    executed,
    ...(options.providerOpaqueReference
      ? { providerOpaqueReference: options.providerOpaqueReference }
      : {}),
  }
}

function temporaryRoot(context: { after: (callback: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-conversation-turn-ledger-"))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function spawnHoldingWorker(
  rootDir: string,
  releasePath: string,
  driverRunId: string,
  turnKey: string,
  ttlMs: number,
) {
  const workerPath = fileURLToPath(new URL("../fixtures/codevalanche-conversation-turn-ledger-worker.mts", import.meta.url))
  const child = spawn(process.execPath, [
    "--experimental-strip-types",
    "--experimental-specifier-resolution=node",
    workerPath,
    "hold",
    rootDir,
    IDENTITY.tenantId,
    IDENTITY.workspaceId,
    IDENTITY.conversationId,
    driverRunId,
    turnKey,
    releasePath,
    String(ttlMs),
  ], { stdio: ["ignore", "pipe", "pipe"] })
  const state = { child, stdout: "", stderr: "" }
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => { state.stdout += chunk })
  child.stderr.on("data", (chunk: string) => { state.stderr += chunk })
  return state
}

type WorkerState = ReturnType<typeof spawnHoldingWorker>

async function waitForWorker(worker: WorkerState, marker: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!worker.stdout.includes(marker)) {
    if (workerExited(worker)) throw new Error(`worker exited early: ${worker.stderr}`)
    if (Date.now() >= deadline) throw new Error(`worker timed out: ${worker.stderr}`)
    await delay(10)
  }
}

async function waitForExit(worker: WorkerState): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!workerExited(worker)) {
    if (Date.now() >= deadline) throw new Error(`worker did not exit: ${worker.stderr}`)
    await delay(10)
  }
}

function workerExited(worker: WorkerState): boolean {
  return worker.child.exitCode !== null || worker.child.signalCode !== null
}

async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error) =>
    error instanceof CodevalancheConversationTurnLedgerError && error.code === code)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
