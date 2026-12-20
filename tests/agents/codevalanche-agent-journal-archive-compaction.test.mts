import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
/**
 * A (owner, 12 Oct 2026): the agent journal's history is ARCHIVED, never deleted.
 *
 * Pinned here, on synthetic signed journals (never the owner's data):
 *  - an old finished run keeps every structural event, its answer, plan, session
 *    identity, final result and file changes; only raw output moves to the
 *    archive, leaving a stub per event (same run, seq and kind);
 *  - recent runs, unfinished runs and runs waiting for the user are untouched;
 *  - the audit file is byte-for-byte unchanged and the chain still verifies;
 *  - the archive reopens: every unmasked record hashes to its audit entry, and
 *    the run's full history is rebuilt from journal + archive;
 *  - secrets are masked in what is kept and in what is archived (#142);
 *  - the backup is a verified copy, kept until the swapped journal verifies
 *    (then removed, #182), and restoring it gives the original back;
 *  - a tampered stub, a tampered or deleted ledger is refused;
 *  - the generation (eventCount, lastMac) survives; files keep real times (#146);
 *  - no space, nothing old, too little to gain: nothing is written;
 *  - a junction planted in the journal root refuses the pass (nothing written through it);
 *  - a run that starts while the archive is written survives the swap.
 *  - 22 Oct 2026: other runs keep working during a pass: what they append at
 *    any phase is carried into the new journal, in order, and the chain and
 *    the checkpoint cover it; an old run a worker or lease holds is never
 *    touched, and a lease taken on an archived run mid-pass aborts the swap --
 *    the next pass reuses (and extends) the backup it already made.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import test, { type TestContext } from "node:test"
import zlib from "node:zlib"

import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
  readCodevalancheAgentDurableEventLogManifest,
  verifyCodevalancheAgentDurableEventLogAudit,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { readCodevalancheAgentDurableEventLogAuditSecret } from "../../lib/agent/codevalancheAgentDurableEventLogAudit.ts"
import {
  readCodevalancheAgentArchivedRun,
  restoreCodevalancheAgentArchivedRunEvents,
} from "../../lib/agent/codevalancheAgentDurableEventLogArchive.ts"
import { resolveCodevalancheAgentDurableEventLogArchiveLedgerPath } from "../../lib/agent/codevalancheAgentDurableEventLogCacheVersion.ts"
import { runCodevalancheAgentJournalCompaction } from "../../lib/agent/codevalancheAgentDurableEventLogCompaction.ts"
import {
  readCodevalancheAgentJournalCompactionBackup,
  restoreCodevalancheAgentJournalFromBackupUnderLocks,
} from "../../lib/agent/codevalancheAgentDurableEventLogCompactionRecovery.ts"
import { initializeCodevalancheAgentDurableEventLogAtPathsWithVerification } from "../../lib/agent/codevalancheAgentDurableEventLogInitialization.ts"
import { acquireCodevalancheRunLease, resolveCodevalancheRunLeasePath } from "../../lib/agent/codevalancheAgentRunLease.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  SYNTHETIC_SECRETS,
  buildSyntheticRunEvents,
  daysAgo,
  writeSyntheticAgentJournal,
} from "../_helpers/codevalancheSyntheticAgentJournal.mts"

const NOW = Date.parse("2026-10-12T12:00:00.000Z")
const OLD = daysAgo(NOW, 10)
const RECENT = daysAgo(NOW, 1)
const PLENTY = () => 1024 ** 4

function tempRoot(t: TestContext, label: string): string {
  const base = fs.mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, `journal-compaction-${label}-`))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return path.join(base, "journal")
}

function fixtureRuns(): CodevalancheAgentEvent[][] {
  return [
    buildSyntheticRunEvents({ runId: "run_old", at: OLD, secrets: true, rawChunks: 6 }),
    buildSyntheticRunEvents({ runId: "run_recent", at: RECENT, secrets: true }),
    buildSyntheticRunEvents({ runId: "run_old_unfinished", at: OLD, terminal: false }),
    buildSyntheticRunEvents({ runId: "run_old_waiting_approval", at: OLD, pendingApproval: true }),
    buildSyntheticRunEvents({ runId: "run_old_waiting_question", at: OLD, pendingQuestion: true }),
  ]
}

function writeFixture(rootDir: string) {
  return writeSyntheticAgentJournal(rootDir, fixtureRuns().flat())
}

const sha = (filePath: string) => createHash("sha256").update(fs.readFileSync(filePath)).digest("hex")
const byRun = (events: readonly CodevalancheAgentEvent[]) => {
  const runs = new Map<string, CodevalancheAgentEvent[]>()
  for (const event of events) runs.set(event.runId, [...(runs.get(event.runId) ?? []), event])
  return runs
}
const payloadOf = (event: CodevalancheAgentEvent | undefined) => (event?.payload ?? {}) as Record<string, unknown>
const compact = (rootDir: string, extra: Partial<Parameters<typeof runCodevalancheAgentJournalCompaction>[0]> = {}) =>
  runCodevalancheAgentJournalCompaction({ rootDir, nowMs: NOW, force: true, readFreeBytes: PLENTY, ...extra })

function auditHashes(auditPath: string): string[] {
  return fs.readFileSync(auditPath, "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { eventHash: string }).eventHash)
}

test("an old finished run keeps its structure, answer, plan, identity, result and file changes; only raw output moves", (t) => {
  const rootDir = tempRoot(t, "keep")
  const { paths } = writeFixture(rootDir)
  const before = byRun(readCodevalancheAgentDurableEvents(rootDir).events)
  const auditBefore = sha(paths.auditPath)
  const eventsBefore = fs.statSync(paths.eventsPath).size

  const result = compact(rootDir)
  assert.equal(result.outcome, "committed", JSON.stringify(result))
  assert.equal(result.eligibleRuns, 1)
  assert.ok(result.archivedEvents > 0)
  assert.ok(result.afterBytes !== null && result.afterBytes < eventsBefore)
  assert.equal(sha(paths.auditPath), auditBefore, "the audit file is never touched")
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)

  const after = byRun(readCodevalancheAgentDurableEvents(rootDir).events)
  for (const runId of ["run_recent", "run_old_unfinished", "run_old_waiting_approval", "run_old_waiting_question"]) {
    assert.deepEqual(after.get(runId), before.get(runId), `${runId} is untouched`)
  }
  const old = after.get("run_old")!
  const original = before.get("run_old")!
  assert.deepEqual(old.map((event) => [event.seq, event.kind]), original.map((event) => [event.seq, event.kind]), "one stub per event")
  for (const [index, event] of old.entries()) {
    const was = original[index]!
    if (!["tool.stdout", "tool.stderr", "evidence.added"].includes(event.kind)) assert.deepEqual(event, was, `${event.kind} is kept whole`)
  }
  const chunks = old.filter((event) => event.kind === "tool.stdout").map((event) => String(payloadOf(event).chunk))
  assert.ok(chunks.some((chunk) => chunk.includes("codevalanche.assistant_delta.v1") && chunk.includes("Answer of run_old")), "the answer is kept")
  assert.ok(chunks.some((chunk) => chunk.includes("codevalanche.agent_plan.v1") && !chunk.includes("raw noise")), "a mixed chunk keeps its frame only")
  assert.ok(!chunks.some((chunk) => chunk.startsWith("raw output")), "raw output is stubbed")
  assert.ok(old.filter((event) => event.kind === "tool.stderr").every((event) => payloadOf(event).chunk === ""))
  const evidence = old.filter((event) => event.kind === "evidence.added").map(payloadOf)
  assert.ok(evidence.every((payload) => payload.line === undefined), "the duplicate line is gone")
  const contents = evidence.map((payload) => String(payload.content))
  assert.ok(contents.some((content) => content.includes("\"subtype\":\"init\"")), "session identity kept")
  assert.ok(contents.some((content) => content.includes("\"type\":\"result\"")), "final result kept")
  assert.ok(contents.some((content) => content.includes("\"name\":\"Write\"")), "file change kept")
  assert.ok(contents.some((content) => content.includes("\"tool_result\"")), "its result kept")
  assert.ok(contents.some((content) => content.startsWith("--- a/a.txt")), "the diff is kept")
  assert.ok(!contents.some((content) => content.includes("thinking 0")), "raw assistant frames are stubbed")

  // #142: no secret of the compacted run survives in the journal or the archive.
  const journalText = fs.readFileSync(paths.eventsPath, "utf8")
  const oldLines = journalText.split("\n").filter((line) => line.includes("\"runId\":\"run_old\""))
  for (const secret of Object.values(SYNTHETIC_SECRETS)) {
    assert.ok(!oldLines.some((line) => line.includes(secret)), `journal: ${secret.slice(0, 6)}`)
  }
  assert.ok(journalText.includes(SYNTHETIC_SECRETS.openai), "recent runs keep their history as written")
  const archived = zlib.gunzipSync(fs.readFileSync(result.archivePath!)).toString("utf8")
  for (const secret of Object.values(SYNTHETIC_SECRETS)) assert.ok(!archived.includes(secret), `archive: ${secret.slice(0, 6)}`)
  assert.ok(archived.includes("[masked·"))
  assert.ok(result.maskedEvents >= 3)
})

test("the archive reopens: unmasked records hash to their audit entries and the run is rebuilt whole", (t) => {
  const rootDir = tempRoot(t, "reader")
  const { paths } = writeFixture(rootDir)
  const original = byRun(readCodevalancheAgentDurableEvents(rootDir).events).get("run_old")!
  const result = compact(rootDir)
  assert.equal(result.outcome, "committed")

  const archived = readCodevalancheAgentArchivedRun({ paths, runId: "run_old" })
  assert.equal(archived.records.length, result.archivedEvents)
  assert.equal(archived.verifiedRecords + archived.maskedRecords, archived.records.length)
  assert.ok(archived.verifiedRecords > 0 && archived.maskedRecords > 0)
  const hashes = auditHashes(paths.auditPath)
  for (const record of archived.records) {
    if (record.masked) continue
    assert.equal(`sha256:${createHash("sha256").update(record.line).digest("hex")}`, hashes[record.lineNumber - 1])
  }
  const live = byRun(readCodevalancheAgentDurableEvents(rootDir).events).get("run_old")!
  const rebuilt = restoreCodevalancheAgentArchivedRunEvents(live, archived)
  for (const [index, event] of rebuilt.entries()) {
    const masked = archived.records.find((record) => record.seq === event.seq)?.masked
    if (!masked && !JSON.stringify(original[index]).includes("[masked")) {
      const wasSecret = Object.values(SYNTHETIC_SECRETS).some((secret) => JSON.stringify(original[index]).includes(secret))
      if (!wasSecret) assert.deepEqual(event, original[index], `seq ${event.seq} comes back exactly`)
    }
  }
  assert.deepEqual(readCodevalancheAgentArchivedRun({ paths, runId: "run_recent" }).records, [], "nothing of a recent run is archived")
})

test("the backup is a verified copy of the journal before, kept; restoring it gives the original back, later lines included", (t) => {
  const rootDir = tempRoot(t, "backup")
  const { paths } = writeFixture(rootDir)
  const originalSha = sha(paths.eventsPath)
  // #182: the backup lives until the swapped journal walks clean; this test
  // restores from a copy of it taken at the swap, when it was still there.
  const copied = path.join(path.dirname(rootDir), "backup-at-swap")
  const result = compact(rootDir, {
    fault: (step) => {
      if (step !== "swapped") return
      const [name] = fs.readdirSync(path.join(rootDir, "backups"))
      fs.cpSync(path.join(rootDir, "backups", name!), copied, { recursive: true })
    },
  })
  assert.equal(result.outcome, "committed")
  assert.equal(result.backupRemoved, true)
  assert.equal(fs.existsSync(result.backupDir!), false, "removed once the swapped journal walked clean")
  const backup = readCodevalancheAgentJournalCompactionBackup(copied)
  assert.equal(backup.state, "committed")
  assert.equal(sha(path.join(copied, "events.jsonl")), originalSha)
  assert.equal(backup.eventsSha256, originalSha)

  // A later run, after the compaction.
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: RECENT, leaseOwnerId: "owner-after" })
  for (const event of buildSyntheticRunEvents({ runId: "run_after", at: RECENT })) store.append(event)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  const beforeRestore = readCodevalancheAgentDurableEvents(rootDir).events.filter((event) => event.runId === "run_after")

  const manifest = readCodevalancheAgentDurableEventLogManifest(rootDir)
  const secret = readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, manifest.audit!.keyId)
  restoreCodevalancheAgentJournalFromBackupUnderLocks({ paths, manifest, secret, backupDir: copied })
  assert.equal(fs.existsSync(resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths)), false)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  const restored = readCodevalancheAgentDurableEvents(rootDir).events
  assert.ok(fs.readFileSync(paths.eventsPath).subarray(0, backup.eventsBytes).equals(fs.readFileSync(path.join(copied, "events.jsonl"))))
  assert.deepEqual(restored.filter((event) => event.runId === "run_after"), beforeRestore)
  assert.ok(fs.existsSync(copied), "a restore reads the backup, never removes it")
})

test("a tampered stub, a tampered ledger and a deleted ledger are all refused", (t) => {
  const rootDir = tempRoot(t, "tamper")
  const { paths } = writeFixture(rootDir)
  assert.equal(compact(rootDir).outcome, "committed")
  const ledgerPath = resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths)
  const journal = fs.readFileSync(paths.eventsPath, "utf8")
  const ledger = fs.readFileSync(ledgerPath, "utf8")

  // A stub is a rewritten line the ledger vouches for: changing it is still a refusal.
  const stub = journal.split("\n").find((line) => line.includes("\"runId\":\"run_old\"") && line.includes("\"chunk\":\"\""))!
  fs.writeFileSync(paths.eventsPath, journal.replace(stub, stub.replace("\"chunk\":\"\"", "\"chunk\":\"x\"")))
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, false)
  fs.writeFileSync(paths.eventsPath, journal)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)

  const parsed = JSON.parse(ledger) as { rewrittenCount: number }
  fs.writeFileSync(ledgerPath, JSON.stringify({ ...parsed, rewrittenCount: parsed.rewrittenCount - 1 }))
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, false)
  fs.rmSync(ledgerPath)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, false, "without its ledger a stub fails its audit hash")
  fs.writeFileSync(ledgerPath, ledger)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
})

test("the generation survives: same eventCount and lastMac, appends verify after, the next open uses the checkpoint, real file times", (t) => {
  const rootDir = tempRoot(t, "generation")
  const { paths, eventCount } = writeFixture(rootDir)
  const headBefore = JSON.parse(fs.readFileSync(paths.headPath, "utf8")) as { eventCount: number; lastMac: string }
  assert.equal(compact(rootDir).outcome, "committed")
  const headAfter = JSON.parse(fs.readFileSync(paths.headPath, "utf8")) as { eventCount: number; lastMac: string; eventsBytes: number }
  assert.equal(headAfter.eventCount, eventCount)
  assert.equal(headAfter.lastMac, headBefore.lastMac)
  assert.equal(headAfter.eventsBytes, fs.statSync(paths.eventsPath).size)
  assert.equal(fs.readFileSync(paths.anchorPath, "utf8"), fs.readFileSync(paths.headPath, "utf8"))
  assert.notEqual(fs.statSync(paths.eventsPath).mtime.getUTCFullYear(), 2000)

  const opened = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, { createdAt: RECENT })
  assert.equal(opened.readSource, "checkpoint", "the compaction left the checkpoint the app opens on")
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: RECENT, leaseOwnerId: "owner-generation" })
  store.append(buildSyntheticRunEvents({ runId: "run_next", at: RECENT })[0]!)
  const head = JSON.parse(fs.readFileSync(paths.headPath, "utf8")) as { eventCount: number }
  assert.equal(head.eventCount, eventCount + 1, "the head's counter is the generation")
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
})

test("nothing is written when there is no room, nothing old, or too little to gain; a second pass changes nothing", (t) => {
  const rootDir = tempRoot(t, "skips")
  const { paths } = writeFixture(rootDir)
  const originalSha = sha(paths.eventsPath)
  const backups = path.join(rootDir, "backups")

  const below = runCodevalancheAgentJournalCompaction({ rootDir, nowMs: NOW, readFreeBytes: PLENTY })
  assert.deepEqual([below.outcome, below.reason], ["skipped", "below_threshold"])
  const small = runCodevalancheAgentJournalCompaction({ rootDir, nowMs: NOW, thresholdBytes: 1, readFreeBytes: PLENTY })
  assert.deepEqual([small.outcome, small.reason], ["skipped", "nothing_to_archive"], "too little to be worth a backup")
  const young = compact(rootDir, { nowMs: Date.parse(OLD) + 60_000 })
  assert.deepEqual([young.outcome, young.reason], ["skipped", "nothing_to_archive"])
  const full = compact(rootDir, { readFreeBytes: () => 1024 })
  assert.deepEqual([full.outcome, full.reason], ["refused", "insufficient_space"])
  assert.ok(full.requiredBytes! > full.freeBytes!)
  assert.equal(sha(paths.eventsPath), originalSha)
  assert.equal(fs.existsSync(backups), false, "a refused or skipped pass writes no backup")

  assert.equal(compact(rootDir).outcome, "committed")
  const compactedSha = sha(paths.eventsPath)
  const again = compact(rootDir)
  assert.deepEqual([again.outcome, again.reason], ["skipped", "nothing_to_archive"])
  assert.equal(sha(paths.eventsPath), compactedSha)
  assert.equal(fs.existsSync(backups), false, "#182: the committed pass removed its backup; the skipped one wrote none")
})

test("an append during rewrite is preserved in the compacted journal", (t) => {
  const rootDir = tempRoot(t, "online")
  writeFixture(rootDir)
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: RECENT, leaseOwnerId: "owner-online" })
  const event = buildSyntheticRunEvents({ runId: "run_started_meanwhile", at: RECENT })[0]!
  const result = compact(rootDir, { fault: (step) => { if (step === "verified") store.append(event) } })
  assert.equal(result.outcome, "committed")
  assert.equal(result.backupRemoved, true)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir, event.runId).events, [event])
})

test("22 Oct 2026: a pass runs while another run works; what it appends at every phase is kept, in order, and verifies", (t) => {
  const rootDir = tempRoot(t, "live")
  const { paths, eventCount } = writeFixture(rootDir)
  // A live run elsewhere: its lease is held for the whole pass, and it writes during each phase.
  acquireCodevalancheRunLease({ rootDir, runId: "run_recent", ownerId: "owner-live-elsewhere" })
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: RECENT, leaseOwnerId: "owner-live" })
  const live = buildSyntheticRunEvents({ runId: "run_live", at: RECENT, rawChunks: 2 })
  let next = 0
  const appendSome = (count: number) => { for (const stop = next + count; next < stop; next += 1) store.append(live[next]!) }
  appendSome(2)
  const result = compact(rootDir, {
    fault: (step) => {
      if (step === "backup-written") appendSome(3) // before the rewrite reads the snapshot
      if (step === "verified") appendSome(4) // copied by the catch-up outside the locks
      if (step === "caught-up") appendSome(2) // copied under the locks, right before the swap
    },
  })
  assert.equal(result.outcome, "committed", JSON.stringify(result))
  assert.equal(result.eligibleRuns, 1)
  assert.equal(result.caughtUpEvents, 9, "every line appended after the snapshot was carried over")
  assert.deepEqual(result.heldRuns, { open: 2, awaitingUser: 2, recent: 1, held: 0 })
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  const head = JSON.parse(fs.readFileSync(paths.headPath, "utf8")) as { eventCount: number; eventsBytes: number }
  assert.equal(head.eventCount, eventCount + 11)
  assert.equal(head.eventsBytes, fs.statSync(paths.eventsPath).size)
  const events = readCodevalancheAgentDurableEvents(rootDir).events
  assert.deepEqual(events.filter((event) => event.runId === "run_live"), live.slice(0, 11), "none lost, none reordered")
  assert.deepEqual(events.slice(-11).map((event) => event.runId), Array(11).fill("run_live"), "after the compacted history, in journal order")
  assert.ok(fs.readFileSync(paths.eventsPath, "utf8").split("\n").filter((line) => line.includes("\"runId\":\"run_old\"")).every((line) => !line.includes("raw output")))

  const opened = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, { createdAt: RECENT })
  assert.equal(opened.readSource, "checkpoint", "the checkpoint written at the swap covers the copied lines")
  appendSome(live.length - next)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true, "the run goes on writing after the swap")
  assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir).events.filter((event) => event.runId === "run_live"), live)
})

test("an old finished run a worker or lease still holds is never touched; the pass is retried, not paced", (t) => {
  const rootDir = tempRoot(t, "held")
  const { paths } = writeFixture(rootDir)
  const originalSha = sha(paths.eventsPath)
  acquireCodevalancheRunLease({ rootDir, runId: "run_old", ownerId: "owner-holding-old" })
  const held = compact(rootDir)
  assert.deepEqual([held.outcome, held.reason, held.eligibleRuns, held.heldRuns?.held], ["aborted", "run_held", 0, 1])
  assert.equal(sha(paths.eventsPath), originalSha)
  assert.equal(fs.existsSync(path.join(rootDir, "events.compaction-state.json")), false, "no pacing: it asks again soon")
  fs.rmSync(resolveCodevalancheRunLeasePath(rootDir, "run_old"))
  assert.equal(compact(rootDir).outcome, "committed")
})

test("a lease taken on an archived run mid-pass aborts the swap; the next pass extends the same backup", (t) => {
  const rootDir = tempRoot(t, "abort")
  const { paths } = writeFixture(rootDir)
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: RECENT, leaseOwnerId: "owner-abort" })
  const aborted = compact(rootDir, {
    fault: (step) => {
      if (step !== "verified") return
      store.append(buildSyntheticRunEvents({ runId: "run_started_meanwhile", at: RECENT })[0]!)
      acquireCodevalancheRunLease({ rootDir, runId: "run_old", ownerId: "owner-reviving-old" })
    },
  })
  assert.deepEqual([aborted.outcome, aborted.reason], ["aborted", "run_held"])
  assert.equal(fs.existsSync(resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths)), false)
  assert.deepEqual(fs.readdirSync(rootDir).filter((name) => name.includes("compacting")), [])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  assert.equal(readCodevalancheAgentJournalCompactionBackup(aborted.backupDir!).state, "prepared")
  fs.rmSync(resolveCodevalancheRunLeasePath(rootDir, "run_old"))

  const atSwap: Array<{ backup: ReturnType<typeof readCodevalancheAgentJournalCompactionBackup>; sha: string }> = []
  const next = compact(rootDir, {
    fault: (step) => {
      if (step === "swapped") atSwap.push({ backup: readCodevalancheAgentJournalCompactionBackup(aborted.backupDir!), sha: sha(path.join(aborted.backupDir!, "events.jsonl")) })
    },
  })
  assert.equal(next.outcome, "committed")
  assert.equal(next.backupDir, aborted.backupDir, "the prepared backup is reused, not copied again")
  const { backup, sha: backupSha } = atSwap[0]!
  assert.equal(backup.state, "committed")
  assert.equal(backup.eventCount, (JSON.parse(fs.readFileSync(paths.headPath, "utf8")) as { eventCount: number }).eventCount)
  assert.equal(backupSha, backup.eventsSha256)
  assert.equal(fs.existsSync(next.backupDir!), false, "#182: removed once the swap verified")
  assert.ok(readCodevalancheAgentDurableEvents(rootDir).events.some((event) => event.runId === "run_started_meanwhile"))
})

test("a junction planted in the journal root cannot send the backup or the archive elsewhere: the pass is refused, nothing changes", (t) => {
  for (const planted of ["backups", "archive"]) {
    const rootDir = tempRoot(t, `junction-${planted}`)
    const outside = tempRoot(t, `junction-${planted}-outside`)
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, "sentinel.txt"), "unchanged")
    const { paths } = writeFixture(rootDir)
    const originalSha = sha(paths.eventsPath)
    fs.symlinkSync(outside, path.join(rootDir, planted), process.platform === "win32" ? "junction" : "dir")
    assert.throws(() => compact(rootDir), /symlink or junction/u, planted)
    assert.deepEqual(fs.readdirSync(outside), ["sentinel.txt"], `nothing was written through ${planted}`)
    assert.equal(sha(paths.eventsPath), originalSha)
    assert.equal(fs.existsSync(resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths)), false)
    assert.deepEqual(fs.readdirSync(rootDir).filter((name) => name.includes("compacting")), [])
    assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  }
})

