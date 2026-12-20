import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
/**
 * #182 (13 Oct 2026): a compaction's backup -- a full copy of the journal as it
 * was, with the secrets the pass masks still in it -- lives only as long as
 * crash recovery may need it, i.e. while a swap transaction names it.
 *
 * Pinned on synthetic signed journals (never the owner's data):
 *  - a committed pass whose new journal walks clean removes its backup: nothing
 *    under the journal root holds the masked secrets any more;
 *  - killed after the swap, before that cleanup: the backup is already labelled
 *    committed, nothing references it, and the journal worker's open at the
 *    next start removes it;
 *  - a backup an older version left (committed, never removed) goes with the
 *    next pass, even one with nothing to archive; a prepared backup, a folder
 *    without its label, one holding anything a backup never holds, and one kept
 *    for a reason all stay;
 *  - while a swap transaction is pending nothing is removed, and a crash
 *    mid-swap whose new journal does not verify is still restored from it;
 *  - a backup whose post-swap walk is not clean is kept, with the reason.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import test, { type TestContext } from "node:test"
import zlib from "node:zlib"

import { readCodevalancheAgentDurableEvents, verifyCodevalancheAgentDurableEventLogAudit } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { resolveCodevalancheAgentDurableEventLogArchiveLedgerPath } from "../../lib/agent/codevalancheAgentDurableEventLogCacheVersion.ts"
import { runCodevalancheAgentJournalCompaction } from "../../lib/agent/codevalancheAgentDurableEventLogCompaction.ts"
import {
  CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST,
  CODEVALANCHE_AGENT_JOURNAL_COMPACTION_TRANSACTION_FILE,
  readCodevalancheAgentJournalCompactionBackup,
  retireCodevalancheAgentJournalCompactionBackups,
} from "../../lib/agent/codevalancheAgentDurableEventLogCompactionRecovery.ts"
import { initializeCodevalancheAgentDurableEventLogAtPathsWithVerification } from "../../lib/agent/codevalancheAgentDurableEventLogInitialization.ts"
import type { CodevalancheAgentDurableEventLogPaths } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { SYNTHETIC_SECRETS, buildSyntheticRunEvents, daysAgo, writeSyntheticAgentJournal } from "../_helpers/codevalancheSyntheticAgentJournal.mts"

const NOW = Date.parse("2026-10-13T12:00:00.000Z")
const OLD = daysAgo(NOW, 10)
const RECENT = daysAgo(NOW, 1)
const PLENTY = () => 1024 ** 4

function fixture(t: TestContext, label: string) {
  const base = fs.mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, `journal-backup-retire-${label}-`))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const rootDir = path.join(base, "journal")
  const { paths } = writeSyntheticAgentJournal(rootDir, [
    ...buildSyntheticRunEvents({ runId: "run_old", at: OLD, secrets: true, rawChunks: 6 }),
    ...buildSyntheticRunEvents({ runId: "run_recent", at: RECENT }),
  ])
  return { base, rootDir, paths, originalSha: sha(paths.eventsPath), counts: runCounts(rootDir) }
}

const sha = (filePath: string) => createHash("sha256").update(fs.readFileSync(filePath)).digest("hex")
const compact = (rootDir: string, extra: Partial<Parameters<typeof runCodevalancheAgentJournalCompaction>[0]> = {}) =>
  runCodevalancheAgentJournalCompaction({ rootDir, nowMs: NOW, force: true, readFreeBytes: PLENTY, ...extra })
const backupsOf = (rootDir: string) => {
  const directory = path.join(rootDir, "backups")
  return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : []
}
const backupDir = (rootDir: string, name: string) => path.join(rootDir, "backups", name)
const onlyBackup = (rootDir: string) => {
  const names = backupsOf(rootDir)
  assert.equal(names.length, 1, names.join(","))
  return backupDir(rootDir, names[0]!)
}
const transactionPending = (rootDir: string) => fs.existsSync(path.join(rootDir, CODEVALANCHE_AGENT_JOURNAL_COMPACTION_TRANSACTION_FILE))

function runCounts(rootDir: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const event of readCodevalancheAgentDurableEvents(rootDir).events) counts[event.runId] = (counts[event.runId] ?? 0) + 1
  return counts
}

function filesUnder(directory: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

/** One same-length change to a kept line of the live journal: its audit hash no longer matches. */
function tamperLiveJournal(paths: CodevalancheAgentDurableEventLogPaths): void {
  const text = fs.readFileSync(paths.eventsPath, "utf8")
  const was = "\"runId\":\"run_recent\""
  const at = text.indexOf(was)
  assert.ok(at >= 0)
  fs.writeFileSync(paths.eventsPath, `${text.slice(0, at)}"runId":"run_recenT"${text.slice(at + was.length)}`)
}

/** A copy of a backup folder under another name, its label changed: what an older version would have left. */
function plantBackup(from: string, to: string, label: Record<string, unknown> | null, extra: Record<string, string> = {}): void {
  fs.cpSync(from, to, { recursive: true })
  const manifest = path.join(to, CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST)
  if (label === null) fs.rmSync(manifest)
  else fs.writeFileSync(manifest, `${JSON.stringify({ ...readCodevalancheAgentJournalCompactionBackup(from), ...label }, null, 2)}\n`)
  for (const [name, contents] of Object.entries(extra)) fs.writeFileSync(path.join(to, name), contents)
}

/** The journal worker's open at app start (`codevalancheDesktopJournalWorker.ts`, prepare mode), as its own process. */
function prepareAtStart(rootDir: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", path.resolve("lib/desktop/codevalancheDesktopJournalWorker.ts")], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => { stdout += String(data) })
    child.stderr.on("data", (data) => { stderr += String(data) })
    child.on("error", reject)
    child.on("close", (code) => {
      try {
        resolve(JSON.parse(stdout.trim()) as Record<string, unknown>)
      } catch {
        reject(new Error(`journal worker: code=${code} stdout=${stdout.slice(0, 400)} stderr=${stderr.slice(0, 400)}`))
      }
    })
    child.stdin.end(JSON.stringify({ rootDir }))
  })
}

test("an automatic pass returns below the live budget even when less than a batch is eligible", (t) => {
  const { rootDir, paths, counts } = fixture(t, "budget")
  const thresholdBytes = fs.statSync(paths.eventsPath).size - 1024
  const result = compact(rootDir, { force: false, thresholdBytes })
  assert.equal(result.outcome, "committed", result.reason)
  assert.ok(result.afterBytes !== null && result.afterBytes < thresholdBytes)
  assert.deepEqual(runCounts(rootDir), counts)
})

test("a committed pass whose new journal walks clean removes its backup: no copy of the unmasked journal is left", (t) => {
  const { rootDir } = fixture(t, "removed")
  const labelAtSwap: string[] = []
  const result = compact(rootDir, {
    fault: (step) => { if (step === "swapped") labelAtSwap.push(readCodevalancheAgentJournalCompactionBackup(onlyBackup(rootDir)).state) },
  })
  assert.equal(result.outcome, "committed", JSON.stringify(result))
  assert.deepEqual(labelAtSwap, ["committed"], "the swap itself labels its backup, before anything removes it")
  assert.equal(result.backupRemoved, true)
  assert.equal(result.removedBackups, 1)
  assert.equal(fs.existsSync(result.backupDir!), false)
  assert.deepEqual(backupsOf(rootDir), [], "backups/ is empty")
  for (const file of filesUnder(rootDir)) {
    const text = file.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(file)).toString("utf8") : fs.readFileSync(file, "utf8")
    for (const secret of Object.values(SYNTHETIC_SECRETS)) assert.ok(!text.includes(secret), `${path.relative(rootDir, file)}: ${secret.slice(0, 6)}`)
  }
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
})

test("killed after the swap, before the cleanup: the backup is labelled committed, nothing references it, and the next start removes it", async (t) => {
  const { rootDir, counts } = fixture(t, "next-start")
  assert.throws(() => compact(rootDir, { fault: (step) => { if (step === "swapped") throw new Error("simulated kill after the swap") } }), /simulated kill/u)
  assert.equal(readCodevalancheAgentJournalCompactionBackup(onlyBackup(rootDir)).state, "committed")
  assert.equal(transactionPending(rootDir), false)

  const verdict = await prepareAtStart(rootDir)
  assert.equal(verdict.ok, true, JSON.stringify(verdict))
  assert.deepEqual(backupsOf(rootDir), [], "the next start removed it")
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  assert.deepEqual(runCounts(rootDir), counts)
})

test("a backup an older version left goes with the next pass, even one with nothing to archive; prepared, unlabelled, foreign and kept ones stay", (t) => {
  const { rootDir } = fixture(t, "leftovers")
  // A pass killed once its backup was written: a prepared backup, still the start of the journal.
  assert.throws(() => compact(rootDir, { fault: (step) => { if (step === "backup-written") throw new Error("simulated kill") } }), /simulated kill/u)
  const prepared = onlyBackup(rootDir)
  const preparedName = path.basename(prepared)
  plantBackup(prepared, backupDir(rootDir, "journal-20261001T000000Z-oldcommit"), { state: "committed" })
  plantBackup(prepared, backupDir(rootDir, "journal-20261001T000000Z-oldkept"), { state: "committed", retained: "post_swap_walk_unclean:planted" })
  plantBackup(prepared, backupDir(rootDir, "journal-20261001T000000Z-nolabel"), null)
  plantBackup(prepared, backupDir(rootDir, "journal-20261001T000000Z-foreign"), { state: "committed" }, { "notes.txt": "the owner's own file" })
  const foreignFiles = fs.readdirSync(backupDir(rootDir, "journal-20261001T000000Z-foreign")).sort()

  const idle = compact(rootDir, { nowMs: Date.parse(OLD) + 60_000 })
  assert.deepEqual([idle.outcome, idle.reason], ["skipped", "nothing_to_archive"])
  assert.equal(idle.removedBackups, 1)
  assert.deepEqual(backupsOf(rootDir), [
    "journal-20261001T000000Z-foreign", "journal-20261001T000000Z-nolabel", "journal-20261001T000000Z-oldkept", preparedName,
  ].sort())

  const next = compact(rootDir)
  assert.equal(next.outcome, "committed", JSON.stringify(next))
  assert.equal(next.backupDir, prepared, "the prepared backup is reused")
  assert.equal(next.backupRemoved, true)
  assert.deepEqual(backupsOf(rootDir), ["journal-20261001T000000Z-foreign", "journal-20261001T000000Z-nolabel", "journal-20261001T000000Z-oldkept"])
  assert.deepEqual(fs.readdirSync(backupDir(rootDir, "journal-20261001T000000Z-foreign")).sort(), foreignFiles, "nothing of a folder holding a stranger's file is removed")
})

test("nothing is removed while a swap transaction is pending, and a crash mid-swap whose new journal does not verify is still restored from the backup", (t) => {
  const { rootDir, paths, originalSha, counts } = fixture(t, "pending")
  assert.throws(() => compact(rootDir, {
    fault: (step) => {
      if (step !== "events-renamed") return
      tamperLiveJournal(paths)
      throw new Error("simulated kill mid-swap")
    },
  }), /simulated kill/u)
  assert.equal(transactionPending(rootDir), true)
  const pending = onlyBackup(rootDir)
  plantBackup(pending, backupDir(rootDir, "journal-20261001T000000Z-oldcommit"), { state: "committed" })

  assert.equal(retireCodevalancheAgentJournalCompactionBackups({ rootDir }), 0)
  assert.deepEqual(backupsOf(rootDir), ["journal-20261001T000000Z-oldcommit", path.basename(pending)].sort(), "a pending swap keeps every backup")

  // The next open: the new journal does not walk clean, so the backup puts the old one back.
  const opened = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, { createdAt: new Date(NOW).toISOString() })
  assert.equal(opened.verification?.state, "clean")
  assert.equal(transactionPending(rootDir), false)
  assert.equal(sha(paths.eventsPath), originalSha, "the journal before the compaction, back")
  assert.equal(fs.existsSync(resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths)), false)
  assert.deepEqual(runCounts(rootDir), counts)

  // Nothing references either backup any more.
  assert.equal(retireCodevalancheAgentJournalCompactionBackups({ rootDir }), 2)
  assert.deepEqual(backupsOf(rootDir), [])
  const again = compact(rootDir)
  assert.equal(again.outcome, "committed", JSON.stringify(again))
  assert.deepEqual(backupsOf(rootDir), [])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
})

test("a backup whose post-swap walk is not clean is kept, with the reason, and nothing removes it later", (t) => {
  const { rootDir, paths } = fixture(t, "unclean")
  const result = compact(rootDir, { fault: (step) => { if (step === "swapped") tamperLiveJournal(paths) } })
  assert.equal(result.outcome, "committed", JSON.stringify(result))
  assert.equal(result.backupRemoved, false)
  assert.equal(result.removedBackups, 0)
  const kept = readCodevalancheAgentJournalCompactionBackup(onlyBackup(rootDir))
  assert.equal(kept.state, "committed")
  assert.match(String(kept.retained), /^post_swap_walk_unclean:/u)
  assert.equal(retireCodevalancheAgentJournalCompactionBackups({ rootDir }), 0)
  assert.equal(backupsOf(rootDir).length, 1)
})

test("n10 H2.5 with #182: a pass leaves the masked temps an earlier stopped pass left for the owner's Delete, removes a restore's unmasked temp, and works beside them", (t) => {
  const { rootDir, counts } = fixture(t, "masked-temps")
  fs.mkdirSync(path.join(rootDir, "archive"), { recursive: true })
  const masked = [
    path.join(rootDir, "events.jsonl.compacting-20261001T000000Z-0ld0ld00"),
    path.join(rootDir, "archive", "journal-archive-20261001T000000Z-0ld0ld02.jsonl.gz.tmp"),
  ]
  const restoring = path.join(rootDir, "events.jsonl.restoring-20261001T000000Z-0ld0ld01")
  for (const file of [...masked, restoring]) fs.writeFileSync(file, "{\"not\":\"this pass's\"}\n")
  const result = compact(rootDir)
  assert.equal(result.outcome, "committed", JSON.stringify(result))
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true, "the new journal verifies")
  assert.deepEqual(runCounts(rootDir), counts, "every run whole")
  for (const file of masked) assert.equal(fs.readFileSync(file, "utf8"), "{\"not\":\"this pass's\"}\n", `${path.basename(file)} stays as it was`)
  assert.equal(fs.existsSync(restoring), false, "a restore's temp is a copy of a backup, unmasked: it goes")
  assert.deepEqual(backupsOf(rootDir), [], "no backup is left")
})
