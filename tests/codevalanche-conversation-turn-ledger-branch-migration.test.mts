import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  buildCodevalancheConversationTurnHashes,
  buildCodevalancheConversationTurnWatermark,
  CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS as LEGACY,
  parseCodevalancheConversationTurnWatermark,
  type CodevalancheConversationTurnReplayFact,
} from "../lib/codevalanche/workspace/conversationTurnLedgerContract.ts"
import { buildCodevalancheConversationTurnRecordDigest, parseCodevalancheConversationTurnJournal } from "../lib/codevalanche/workspace/conversationTurnLedgerJournal.ts"
import { resolveCodevalancheConversationTurnLedgerPaths } from "../lib/codevalanche/workspace/conversationTurnLedgerIo.ts"
import { createServerConversationTurnLedger, readExistingServerConversationTurnLedgerSnapshotVersioned } from "../lib/codevalanche/workspace/conversationTurnLedger.ts"

const SOURCE = { tenantId: "synthetic-tenant", workspaceId: "synthetic-workspace", conversationId: "source" }
const BRANCH = { ...SOURCE, conversationId: "branch" }

function payload(runId: string) {
  const userMessage = { id: `user-${runId}`, body: `Request ${runId}`, createdAt: "2026-10-01T00:00:00.000Z" }
  const assistantMessage = { id: `assistant-${runId}`, body: `Answer ${runId} ș 🧭`, createdAt: "2026-10-01T00:00:01.000Z" }
  const replayFacts: CodevalancheConversationTurnReplayFact[] = []
  return {
    runId, userMessage, assistantMessage, replayFacts,
    hashes: buildCodevalancheConversationTurnHashes({ userMessage, assistantMessage, replayFacts }),
    executed: {
      providerId: "claude", selectedModelId: "claude:sonnet", executedModelId: "claude:sonnet",
      reasoningEffort: "high", requestedMode: "chat", resolvedMode: "chat",
      startedAt: "2026-10-01T00:00:00.000Z", completedAt: "2026-10-01T00:00:01.000Z",
      terminalStatus: "completed" as const, fallbackUsed: false,
      responseContract: { status: "valid" as const, invocationCount: 1, issue: null },
    },
    providerOpaqueReference: null,
  }
}

async function accept(ledger: ReturnType<typeof createServerConversationTurnLedger>, runId: string) {
  const reserved = await ledger.reserve({ driverRunId: `driver-${runId}`, turnKey: `turn-${runId}` })
  assert.ok("handle" in reserved)
  return (await ledger.accept({ handle: reserved.handle, ...payload(runId) })).turn
}

test("a legacy branch migrates its external base and local descendants, then continues without losing turns", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-branch-migration-"))
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }))
  const source = createServerConversationTurnLedger({ rootDir, identity: SOURCE })
  const parent = await accept(source, "parent")
  const anchor = { sourceIdentity: SOURCE, sourceWatermark: parent.watermark }
  const branch = createServerConversationTurnLedger({ rootDir, identity: BRANCH })
  await branch.initialize({ branchAnchor: anchor })
  await accept(branch, "branch-1")
  await accept(branch, "branch-2")

  // An old-domain child can refer to a source outside its own journal.
  // Retag the local records; preserve that external anchor exactly.
  const legacy = resolveCodevalancheConversationTurnLedgerPaths({ rootDir, identity: BRANCH, domains: LEGACY })
  const remapped = new Map<string, string>()
  let previous: string | null = null
  const lines = fs.readFileSync(branch.ledgerFile, "utf8").trim().split("\n").map((line) => {
    const { digest: originalDigest, ...record } = JSON.parse(line)
    record.identityHash = legacy.identityHash
    record.prevDigest = previous
    if (typeof record.baseDigest === "string") record.baseDigest = remapped.get(record.baseDigest) ?? record.baseDigest
    for (const field of ["baseWatermark", "parentWatermark"]) {
      if (typeof record[field] !== "string") continue
      const base = parseCodevalancheConversationTurnWatermark(record[field])
      record[field] = buildCodevalancheConversationTurnWatermark(base.revision, remapped.get(base.digest) ?? base.digest)
    }
    const digest = buildCodevalancheConversationTurnRecordDigest(record, LEGACY)
    remapped.set(originalDigest, digest)
    previous = digest
    return JSON.stringify({ ...record, digest })
  })
  const legacyBytes = Buffer.from(`${lines.join("\n")}\n`)
  // Independent oracle: verify the complete old-domain chain before migration.
  const verified = parseCodevalancheConversationTurnJournal({ bytes: legacyBytes, identity: BRANCH, identityHash: legacy.identityHash, domains: LEGACY })
  assert.deepEqual(verified.acceptedTurns.map(turn => turn.runId), ["branch-1", "branch-2"])
  fs.mkdirSync(legacy.ledgerDir, { recursive: true })
  fs.writeFileSync(legacy.ledgerFile, legacyBytes)
  fs.unlinkSync(branch.ledgerFile)

  const first = await readExistingServerConversationTurnLedgerSnapshotVersioned({ rootDir, identity: BRANCH }, "async")
  assert.ok(first.snapshot)
  assert.deepEqual(first.snapshot.branchAnchor, anchor)
  assert.deepEqual(first.snapshot.acceptedTurns.map(turn => turn.assistantMessage.body), ["Answer branch-1 ș 🧭", "Answer branch-2 ș 🧭"])
  assert.equal(first.snapshot.acceptedTurns[0].parentWatermark, parent.watermark)
  assert.equal(first.snapshot.acceptedTurns[1].parentWatermark, first.snapshot.acceptedTurns[0].watermark)
  assert.notEqual(first.snapshot.acceptedTurns[0].watermark, verified.acceptedTurns[0].watermark)
  assert.deepEqual(fs.readFileSync(legacy.ledgerFile), legacyBytes)
  const repeated = readExistingServerConversationTurnLedgerSnapshotVersioned({ rootDir, identity: BRANCH })
  assert.equal(repeated.version, first.version)
  assert.equal(repeated.snapshot, first.snapshot)

  const reopened = createServerConversationTurnLedger({ rootDir, identity: BRANCH })
  await accept(reopened, "branch-3")
  const delta = await reopened.queryDelta({ afterWatermark: anchor.sourceWatermark })
  assert.deepEqual(delta.turns.map(turn => turn.runId), ["branch-1", "branch-2", "branch-3"])
  assert.equal(delta.turns[2].parentWatermark, delta.turns[1].watermark)
})
