import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
/**
 * A (owner, 12 Oct 2026): an archive compaction killed at ANY point leaves the
 * old journal or the new one -- never a broken one -- and the next open says
 * which, finishing or undoing the swap before anything reads the journal.
 *
 * Two kinds of kill, on synthetic signed journals:
 *  - in process, at every step (a fault that throws and, like a kill, cleans
 *    nothing up);
 *  - a real child process SIGKILLed at the riskiest steps, so its lock files
 *    stay behind with a dead PID, exactly as on a crash.
 * 22 Oct 2026: and in process again, at every step, while another run keeps
 * appending through the phases a pass no longer locks it out of.
 * After each: the journal opens clean, every run has all of its events, no
 * temp journal or swap transaction is left, the backup is still there --
 * labelled committed when the swap had happened -- and a second compaction
 * completes and removes it (#182).
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import test, { type TestContext } from "node:test"

import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
  resolveCodevalancheAgentDurableEventLogPaths,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { resolveCodevalancheAgentDurableEventLogArchiveLedgerPath } from "../../lib/agent/codevalancheAgentDurableEventLogCacheVersion.ts"
import {
  runCodevalancheAgentJournalCompaction,
  type CodevalancheAgentJournalCompactionStep,
} from "../../lib/agent/codevalancheAgentDurableEventLogCompaction.ts"
import {
  CODEVALANCHE_AGENT_JOURNAL_COMPACTION_TRANSACTION_FILE,
  readCodevalancheAgentJournalCompactionBackup,
} from "../../lib/agent/codevalancheAgentDurableEventLogCompactionRecovery.ts"
import { initializeCodevalancheAgentDurableEventLogAtPathsWithVerification } from "../../lib/agent/codevalancheAgentDurableEventLogInitialization.ts"
import { buildSyntheticRunEvents, daysAgo, writeSyntheticAgentJournal } from "../_helpers/codevalancheSyntheticAgentJournal.mts"

const NOW = Date.parse("2026-10-12T12:00:00.000Z")
const STEPS: CodevalancheAgentJournalCompactionStep[] = [
  "backup-written", "rewrite-midway", "verified", "caught-up", "transaction-written", "events-renamed", "ledger-written", "head-written",
]
/** Up to here the live journal is the old one; from the rename on it is the new one. */
const ROLLS_FORWARD = new Set<CodevalancheAgentJournalCompactionStep>(["events-renamed", "ledger-written", "head-written"])

function fixture(t: TestContext, label: string) {
  const base = fs.mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, `journal-compaction-crash-${label}-`))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const rootDir = path.join(base, "journal")
  writeSyntheticAgentJournal(rootDir, [
    ...buildSyntheticRunEvents({ runId: "run_old_a", at: daysAgo(NOW, 12), secrets: true, rawChunks: 8 }),
    ...buildSyntheticRunEvents({ runId: "run_old_b", at: daysAgo(NOW, 9), rawChunks: 8 }),
    ...buildSyntheticRunEvents({ runId: "run_recent", at: daysAgo(NOW, 2) }),
  ])
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  const counts = runCounts(rootDir)
  return { rootDir, paths, counts, originalBytes: fs.statSync(paths.eventsPath).size, originalSha: sha(paths.eventsPath) }
}

const sha = (filePath: string, bytes?: number) => createHash("sha256").update(fs.readFileSync(filePath).subarray(0, bytes)).digest("hex")

function runCounts(rootDir: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const event of readCodevalancheAgentDurableEvents(rootDir).events) counts[event.runId] = (counts[event.runId] ?? 0) + 1
  return counts
}

/** What the next boot sees: the app's own open, then a whole read. */
function assertWholeAfterBoot(input: ReturnType<typeof fixture>, expect: "old" | "new", step: string): void {
  const opened = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(input.paths, { createdAt: new Date(NOW).toISOString() })
  assert.equal(opened.verification?.state, "clean", `${step}: the journal opens clean`)
  assert.deepEqual(runCounts(input.rootDir), input.counts, `${step}: every run keeps every event`)
  const names = fs.readdirSync(input.rootDir)
  assert.deepEqual(names.filter((name) => name === CODEVALANCHE_AGENT_JOURNAL_COMPACTION_TRANSACTION_FILE), [], `${step}: no swap left pending`)
  const ledger = fs.existsSync(resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(input.paths))
  if (expect === "old") {
    assert.equal(sha(input.paths.eventsPath, input.originalBytes), input.originalSha, `${step}: the old journal, untouched`)
    assert.equal(ledger, false, `${step}: no ledger for the old journal`)
  } else {
    assert.notEqual(sha(input.paths.eventsPath, input.originalBytes), input.originalSha, `${step}: the new journal`)
    assert.equal(ledger, true, `${step}: the new journal's ledger`)
  }
  const backups = path.join(input.rootDir, "backups")
  if (step.endsWith("+next")) {
    assert.equal(fs.existsSync(backups), false, `${step}: the backup is gone once nothing can need it`)
  } else if (step !== "none") {
    const names = fs.readdirSync(backups)
    assert.equal(names.length, 1, `${step}: the backup is kept`)
    const label = readCodevalancheAgentJournalCompactionBackup(path.join(backups, names[0]!)).state
    assert.equal(label, ROLLS_FORWARD.has(step) ? "committed" : "prepared", `${step}: the backup says whether its swap happened`)
  }
}

for (const step of STEPS) {
  test(`killed in process at ${step}: the next open finds the ${ROLLS_FORWARD.has(step) ? "new" : "old"} journal, whole`, (t) => {
    const input = fixture(t, `inproc-${step}`)
    assert.throws(() => runCodevalancheAgentJournalCompaction({
      rootDir: input.rootDir, nowMs: NOW, force: true, readFreeBytes: () => 1024 ** 4,
      fault: (at) => { if (at === step) throw new Error(`simulated kill at ${at}`) },
    }), /simulated kill/)
    assertWholeAfterBoot(input, ROLLS_FORWARD.has(step) ? "new" : "old", step)
    // And the next pass finishes the job (or finds it done).
    const next = runCodevalancheAgentJournalCompaction({ rootDir: input.rootDir, nowMs: NOW, force: true, readFreeBytes: () => 1024 ** 4 })
    assert.ok(next.outcome === "committed" || (next.outcome === "skipped" && next.reason === "nothing_to_archive"), JSON.stringify(next))
    assertWholeAfterBoot(input, "new", `${step}+next`)
    // n10 H2.5 with #182: the killed pass's new-journal and archive temps hold
    // masked data only and stay for the owner's Delete (Settings > Disk space);
    // the next pass wrote and removed only its own. No unmasked copy is left.
    assert.ok(fs.readdirSync(input.rootDir).filter((name) => name.includes(".compacting-")).length <= 1, `${step}: at most the killed pass's own temp`)
    assert.deepEqual(fs.readdirSync(input.rootDir).filter((name) => name.includes(".restoring-")), [], `${step}: no restore temp`)
    assert.ok(fs.readdirSync(path.join(input.rootDir, "archive")).filter((name) => name.endsWith(".tmp")).length <= 1, `${step}: at most the killed pass's own archive temp`)
  })
}

/** The phases a pass holds no journal lock in; a writer appends there. */
const APPENDS_AT = new Set<CodevalancheAgentJournalCompactionStep>(["backup-written", "rewrite-midway", "verified", "caught-up"])

for (const step of STEPS) {
  test(`killed in process at ${step} while another run appends: nothing it wrote is lost`, (t) => {
    const input = fixture(t, `live-${step}`)
    const store = createJsonlCodevalancheAgentEventStore({ rootDir: input.rootDir, createdAt: daysAgo(NOW, 0), leaseOwnerId: "owner-crash-live" })
    const live = buildSyntheticRunEvents({ runId: "run_live", at: daysAgo(NOW, 0), rawChunks: 2 })
    let appended = 0
    store.append(live[appended++]!)
    assert.throws(() => runCodevalancheAgentJournalCompaction({
      rootDir: input.rootDir, nowMs: NOW, force: true, readFreeBytes: () => 1024 ** 4,
      fault: (at) => {
        if (APPENDS_AT.has(at)) { store.append(live[appended++]!); store.append(live[appended++]!) }
        if (at === step) throw new Error(`simulated kill at ${at}`)
      },
    }), /simulated kill/)
    const expected = { ...input.counts, run_live: appended }
    assertWholeAfterBoot({ ...input, counts: expected }, ROLLS_FORWARD.has(step) ? "new" : "old", step)
    assert.deepEqual(readCodevalancheAgentDurableEvents(input.rootDir).events.filter((event) => event.runId === "run_live"), live.slice(0, appended))
    // The run goes on; the next pass finishes the job.
    store.append(live[appended++]!)
    const next = runCodevalancheAgentJournalCompaction({ rootDir: input.rootDir, nowMs: NOW, force: true, readFreeBytes: () => 1024 ** 4 })
    assert.ok(next.outcome === "committed" || (next.outcome === "skipped" && next.reason === "nothing_to_archive"), JSON.stringify(next))
    assertWholeAfterBoot({ ...input, counts: { ...input.counts, run_live: appended } }, "new", `${step}+next`)
  })
}

function killChildAt(rootDir: string, step: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types",
      "--experimental-specifier-resolution=node",
      path.resolve("tests/fixtures/codevalanche-agent-journal-compaction-crash-worker.mts"),
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CODEVALANCHE_COMPACTION_CRASH_ROOT: rootDir,
        CODEVALANCHE_COMPACTION_CRASH_STEP: step,
        CODEVALANCHE_COMPACTION_CRASH_NOW: String(NOW),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => { stdout += String(data) })
    child.stderr.on("data", (data) => { stderr += String(data) })
    child.on("error", reject)
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}

for (const step of ["rewrite-midway", "transaction-written", "events-renamed", "head-written"] as const) {
  test(`a worker process SIGKILLed at ${step} leaves a journal the next open makes whole`, async (t) => {
    const input = fixture(t, `child-${step}`)
    const died = await killChildAt(input.rootDir, step)
    assert.ok(died.code !== 0, `the worker died (code=${died.code} signal=${died.signal} stdout=${died.stdout} stderr=${died.stderr.slice(0, 400)})`)
    assert.ok(!died.stdout.includes("completed"), died.stdout)
    // Its lock files may remain, owned by a dead PID: the open recovers them.
    assertWholeAfterBoot(input, ROLLS_FORWARD.has(step) ? "new" : "old", step)
  })
}
