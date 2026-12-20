/**
 * U3 — the conversation-turn ledger hash domains across `ea39fa1a9`.
 *
 * Fixtures are real ledgers written by the production writer and then rewritten
 * into the pre-rename domain set: legacy directory segments, legacy
 * `identityHash`, and a legacy record chain with every intra-ledger digest
 * reference remapped. That is precisely what an installed user has on disk, and
 * the current build looks in a different directory entirely.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheConversationTurnHashes,
  buildCodevalancheConversationTurnIdentityHash,
  buildCodevalancheConversationTurnWatermark,
  hashCodevalancheConversationTurnValue,
  parseCodevalancheConversationTurnWatermark,
  CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
  CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  type CodevalancheConversationTurnExecutedMetadata,
  type CodevalancheConversationTurnHashDomains,
  type CodevalancheConversationTurnIdentity,
} from "../../lib/codevalanche/workspace/conversationTurnLedgerContract.ts"
import {
  buildCodevalancheConversationTurnRecordDigest,
} from "../../lib/codevalanche/workspace/conversationTurnLedgerJournal.ts"
import {
  resolveCodevalancheConversationTurnLedgerPaths,
} from "../../lib/codevalanche/workspace/conversationTurnLedgerIo.ts"
import {
  publishCanonicalCodevalancheConversationTurnLedger,
} from "../../lib/codevalanche/workspace/conversationTurnLedgerDomainMigration.ts"
import {
  createServerConversationTurnLedger,
  readExistingServerConversationTurnLedgerSnapshot,
} from "../../lib/codevalanche/workspace/conversationTurnLedger.ts"

const IDENTITY: CodevalancheConversationTurnIdentity = {
  tenantId: "tenant-a",
  workspaceId: "workspace-a",
  conversationId: "conversation-a",
}

test("the legacy and canonical domain sets name different directories and different hashes", () => {
  const rootDir = path.join(os.tmpdir(), "codevalanche-turn-domain-shapes")
  const canonical = resolveCodevalancheConversationTurnLedgerPaths({ rootDir, identity: IDENTITY })
  const legacy = resolveCodevalancheConversationTurnLedgerPaths({
    rootDir,
    identity: IDENTITY,
    domains: CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  })
  assert.notEqual(canonical.ledgerFile, legacy.ledgerFile)
  assert.notEqual(canonical.identityHash, legacy.identityHash)
  // Both live under the same storage root: only the three digest segments moved.
  assert.equal(canonical.storageRoot, legacy.storageRoot)
  // The legacy segment digest is exactly what a pre-rename build wrote.
  assert.equal(
    path.basename(path.dirname(legacy.ledgerFile)),
    createHash("sha256")
      .update(`creator-conversation-turn-conversation-v1:${IDENTITY.conversationId}`)
      .digest("hex"),
  )
})

test("a pre-rename ledger is discovered, replayed and published canonically", async (context) => {
  const rootDir = temporaryRoot(context)
  const original = await buildLegacyLedgerFixture(rootDir)
  const canonical = resolveCodevalancheConversationTurnLedgerPaths({ rootDir, identity: IDENTITY })
  assert.equal(fs.existsSync(canonical.ledgerFile), false, "nothing canonical exists yet")

  const snapshot = readExistingServerConversationTurnLedgerSnapshot({ rootDir, identity: IDENTITY })
  assert.ok(snapshot, "the pre-rename ledger must be found")
  assert.equal(snapshot.journalRevision, 5)
  assert.equal(snapshot.acceptedTurns.length, 2)
  assert.equal(snapshot.acceptedTurns[0]!.assistantMessage.body, original.assistantBody)

  // The canonical journal now exists, whole, under the canonical domain set.
  const published = fs.readFileSync(canonical.ledgerFile, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(published.map((line) => line.type), ["initialized", "reserved", "accepted", "reserved", "accepted"])
  const canonicalIdentityHash = buildCodevalancheConversationTurnIdentityHash(IDENTITY)
  assert.equal(published.every((line) => line.identityHash === canonicalIdentityHash), true)
  assert.equal(published[0]!.prevDigest, null)
  for (let index = 1; index < published.length; index += 1) {
    assert.equal(published[index]!.prevDigest, published[index - 1]!.digest, `link at line ${index + 1}`)
  }
  // Every intra-ledger reference was remapped in the same pass, to the digest
  // the record now actually has.
  assert.equal(published[1]!.baseDigest, null, "the first reservation has no base")
  assert.equal(published[2]!.parentWatermark, null)
  assert.equal(published[3]!.baseDigest, published[2]!.digest)
  assert.equal(
    parseCodevalancheConversationTurnWatermark(published[3]!.baseWatermark).digest,
    published[2]!.digest,
  )
  assert.equal(
    parseCodevalancheConversationTurnWatermark(published[4]!.parentWatermark).digest,
    published[2]!.digest,
  )
  // The pre-rename file is left exactly as it was; it is the only copy an older
  // shell could still read.
  assert.equal(fs.readFileSync(original.legacyFile, "utf8"), original.legacyText)

  // Idempotent: a second read changes nothing.
  const before = fs.readFileSync(canonical.ledgerFile, "utf8")
  assert.equal(
    publishCanonicalCodevalancheConversationTurnLedger({ rootDir, identity: IDENTITY }),
    "canonical_ledger_present",
  )
  assert.equal(fs.readFileSync(canonical.ledgerFile, "utf8"), before)
})

test("the published ledger keeps accepting turns without mixing domains", async (context) => {
  const rootDir = temporaryRoot(context)
  await buildLegacyLedgerFixture(rootDir)

  const ledger = createServerConversationTurnLedger({ rootDir, identity: IDENTITY })
  const reserved = await ledger.reserve({ driverRunId: "driver-after", turnKey: "turn-after" })
  assert.equal(reserved.state, "reserved")
  if (reserved.state !== "reserved") throw new Error("expected reservation")
  // The new turn's base is the MIGRATED head, not the legacy one.
  assert.equal(reserved.handle.baseRevision, 5)
  const accepted = await ledger.accept({
    handle: reserved.handle,
    ...acceptPayload({ runId: "run-after" }),
  })
  assert.equal(accepted.state, "accepted")
  if (accepted.state !== "accepted") throw new Error("expected acceptance")
  assert.match(accepted.turn.watermark, /^ctv1:7:[a-f0-9]{64}$/)

  const lines = fs.readFileSync(ledger.ledgerFile, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(lines.length, 7)
  const canonicalIdentityHash = buildCodevalancheConversationTurnIdentityHash(IDENTITY)
  assert.equal(lines.every((line) => line.identityHash === canonicalIdentityHash), true)
  // One unbroken chain over the migrated and the newly appended records.
  for (let index = 1; index < lines.length; index += 1) {
    assert.equal(lines[index]!.prevDigest, lines[index - 1]!.digest, `link at line ${index + 1}`)
  }
  // Reading it back verifies every digest under the canonical domain.
  const snapshot = readExistingServerConversationTurnLedgerSnapshot({ rootDir, identity: IDENTITY })
  assert.equal(snapshot?.journalRevision, 7)
  assert.equal(snapshot?.acceptedTurns.length, 3)
})

test("a corrupt pre-rename ledger is refused and nothing is published", async (context) => {
  const rootDir = temporaryRoot(context)
  const fixture = await buildLegacyLedgerFixture(rootDir)
  // Flip one byte of the last record's assistant body without rehashing.
  const lines = fixture.legacyText.trim().split("\n")
  lines[2] = lines[2]!.replace(fixture.assistantBody, `${fixture.assistantBody}!`)
  assert.notEqual(lines[2], fixture.legacyText.trim().split("\n")[2], "the tampering must land")
  fs.writeFileSync(fixture.legacyFile, `${lines.join("\n")}\n`, "utf8")

  assert.throws(
    () => readExistingServerConversationTurnLedgerSnapshot({ rootDir, identity: IDENTITY }),
    /ledger_corrupt/u,
  )
  const canonical = resolveCodevalancheConversationTurnLedgerPaths({ rootDir, identity: IDENTITY })
  assert.equal(fs.existsSync(canonical.ledgerFile), false, "a corrupt ledger is never carried forward")
})

test("domains are never mixed: a half-retagged pre-rename ledger is refused", async (context) => {
  const rootDir = temporaryRoot(context)
  const fixture = await buildLegacyLedgerFixture(rootDir)
  // Someone stamps the CANONICAL identityHash onto records whose digests are
  // still legacy — exactly the shape a one-line alias would have produced.
  const canonicalIdentityHash = buildCodevalancheConversationTurnIdentityHash(IDENTITY)
  fs.writeFileSync(
    fixture.legacyFile,
    fixture.legacyText.replaceAll(fixture.legacyIdentityHash, canonicalIdentityHash),
    "utf8",
  )
  assert.throws(
    () => readExistingServerConversationTurnLedgerSnapshot({ rootDir, identity: IDENTITY }),
    /ledger_identity_mismatch|ledger_corrupt/u,
  )
})

test("a canonical ledger already on disk is never replaced by a legacy one", async (context) => {
  const rootDir = temporaryRoot(context)
  const fixture = await buildLegacyLedgerFixture(rootDir)
  const canonical = resolveCodevalancheConversationTurnLedgerPaths({ rootDir, identity: IDENTITY })
  // Simulate a profile that already ran on the renamed build.
  const freshRoot = temporaryRoot(context)
  const fresh = createServerConversationTurnLedger({ rootDir: freshRoot, identity: IDENTITY })
  await fresh.initialize()
  fs.mkdirSync(path.dirname(canonical.ledgerFile), { recursive: true })
  const canonicalText = fs.readFileSync(fresh.ledgerFile, "utf8")
  fs.writeFileSync(canonical.ledgerFile, canonicalText, "utf8")

  assert.equal(
    publishCanonicalCodevalancheConversationTurnLedger({ rootDir, identity: IDENTITY }),
    "canonical_ledger_present",
  )
  assert.equal(fs.readFileSync(canonical.ledgerFile, "utf8"), canonicalText)
  assert.equal(fs.readFileSync(fixture.legacyFile, "utf8"), fixture.legacyText)
  const snapshot = readExistingServerConversationTurnLedgerSnapshot({ rootDir, identity: IDENTITY })
  assert.equal(snapshot?.journalRevision, 1, "the post-upgrade ledger wins")
})

// ---------------------------------------------------------------------------
// Fixture construction
// ---------------------------------------------------------------------------

/**
 * Writes a real three-record ledger with the production writer, rewrites it
 * into the pre-rename domain set (directory, identityHash, record chain and
 * every intra-ledger digest reference), and removes the canonical copy.
 */
async function buildLegacyLedgerFixture(rootDir: string) {
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-turn-domain-staging-"))
  const assistantBody = "Canonical answer written before the rename"
  const staging = createServerConversationTurnLedger({ rootDir: stagingRoot, identity: IDENTITY })
  await staging.initialize()
  const reserved = await staging.reserve({ driverRunId: "driver-legacy", turnKey: "turn-legacy" })
  if (reserved.state !== "reserved") throw new Error("expected reservation")
  await staging.accept({
    handle: reserved.handle,
    ...acceptPayload({ runId: "run-legacy", assistantBody }),
  })
  // A SECOND turn, so the fixture exercises a non-null parentWatermark and a
  // non-null baseDigest — the intra-ledger references a migration must remap.
  const second = await staging.reserve({ driverRunId: "driver-legacy-2", turnKey: "turn-legacy-2" })
  if (second.state !== "reserved") throw new Error("expected second reservation")
  await staging.accept({
    handle: second.handle,
    ...acceptPayload({ runId: "run-legacy-2" }),
  })
  const canonicalText = fs.readFileSync(staging.ledgerFile, "utf8")
  const legacy = resolveCodevalancheConversationTurnLedgerPaths({
    rootDir,
    identity: IDENTITY,
    domains: CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  })
  const legacyText = retagJournal(
    canonicalText,
    legacy.identityHash,
    CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  )
  fs.mkdirSync(path.dirname(legacy.ledgerFile), { recursive: true })
  fs.writeFileSync(legacy.ledgerFile, legacyText, "utf8")
  fs.rmSync(stagingRoot, { recursive: true, force: true })
  return {
    legacyFile: legacy.ledgerFile,
    legacyText,
    legacyIdentityHash: legacy.identityHash,
    assistantBody,
  }
}

const EXECUTED: CodevalancheConversationTurnExecutedMetadata = {
  providerId: "claude",
  selectedModelId: "claude:sonnet",
  executedModelId: "claude:sonnet",
  reasoningEffort: "high",
  requestedMode: "chat",
  resolvedMode: "chat",
  startedAt: "2026-07-13T10:00:00.000Z",
  completedAt: "2026-07-13T10:00:01.000Z",
  terminalStatus: "completed",
  fallbackUsed: false,
  responseContract: { status: "valid", invocationCount: 1, issue: null },
}

function acceptPayload(options: { runId: string; assistantBody?: string }) {
  const userMessage = {
    id: `user-${options.runId}`,
    body: `User request for ${options.runId}`,
    createdAt: "2026-07-13T09:59:59.000Z",
  }
  const assistantMessage = {
    id: `assistant-${options.runId}`,
    body: options.assistantBody ?? `Canonical answer for ${options.runId}`,
    createdAt: "2026-07-13T10:00:01.000Z",
  }
  const replayFacts = [{
    kind: "context" as const,
    source: "workspace_context",
    content: `Context for ${options.runId}`,
    contentHash: hashCodevalancheConversationTurnValue(`Context for ${options.runId}`),
  }]
  return {
    runId: options.runId,
    userMessage,
    assistantMessage,
    replayFacts,
    hashes: buildCodevalancheConversationTurnHashes({ userMessage, assistantMessage, replayFacts }),
    executed: EXECUTED,
    providerOpaqueReference: null,
  }
}

/**
 * Rewrites a canonical journal into `domains`: new identityHash, new record
 * chain, and every `prevDigest` / `baseDigest` / watermark remapped through the
 * same old-to-new table. This is the exact inverse of the production
 * migration, which is what makes it a faithful pre-rename fixture.
 */
function retagJournal(
  text: string,
  identityHash: string,
  domains: CodevalancheConversationTurnHashDomains,
): string {
  const mapped = new Map<string, string>()
  let previousDigest: string | null = null
  const lines: string[] = []
  for (const line of text.trim().split("\n")) {
    const record = JSON.parse(line) as Record<string, unknown>
    const sourceDigest = record.digest as string
    delete record.digest
    record.identityHash = identityHash
    record.prevDigest = previousDigest
    if (typeof record.baseDigest === "string") record.baseDigest = mapped.get(record.baseDigest)!
    for (const key of ["baseWatermark", "parentWatermark"]) {
      if (typeof record[key] !== "string") continue
      const parsed = parseCodevalancheConversationTurnWatermark(record[key] as string)
      record[key] = buildCodevalancheConversationTurnWatermark(parsed.revision, mapped.get(parsed.digest)!)
    }
    const digest = buildCodevalancheConversationTurnRecordDigest(record, domains)
    mapped.set(sourceDigest, digest)
    previousDigest = digest
    lines.push(JSON.stringify({ ...record, digest }))
  }
  void CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS
  return `${lines.join("\n")}\n`
}

function temporaryRoot(context: { after: (callback: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-turn-domain-"))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
