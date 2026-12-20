import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createJsonlCodevalancheAgentEventStore, readCodevalancheAgentDurableEvents, verifyCodevalancheAgentDurableEventLogAudit } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { initializeCodevalancheAgentDurableEventLogAtPathsWithVerification } from "../../lib/agent/codevalancheAgentDurableEventLogInitialization.ts"
import { runCodevalancheAgentJournalCompaction } from "../../lib/agent/codevalancheAgentDurableEventLogCompaction.ts"
import { buildSyntheticRunEvents, daysAgo, writeSyntheticAgentJournal } from "../_helpers/codevalancheSyntheticAgentJournal.mts"
import { acquireCodevalancheFileLock } from "../../lib/agent/codevalancheFileLock.ts"

test("progress-aware append waiting still times out when a live holder makes no progress", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "journal-stress-stuck-"))
  const lockPath = path.join(root, "lock"), head = path.join(root, "head")
  writeFileSync(head, "unchanged committed head")
  const release = acquireCodevalancheFileLock({ lockPath, recoverStale: false })
  try {
    const began = performance.now()
    assert.throws(() => acquireCodevalancheFileLock({ lockPath, recoverStale: false, timeoutMs: 50, progressPath: head }), /codevalanche_file_lock_held/u)
    assert.ok(performance.now() - began >= 50)
    assert.ok(performance.now() - began < 2000, "an unchanged head cannot extend the wait")
  } finally { release(); rmSync(root, { recursive: true, force: true }) }
})

test("a 200+ MiB journal compacts, reopens and retains every conversation; cost is recorded", { timeout: 120_000 }, t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "journal-stress-large-"))
  try {
    const now = Date.parse("2026-10-18T08:00:00.000Z"), began = performance.now()
    function* events() { for (let i = 0; i < 48; i++) yield* buildSyntheticRunEvents({ runId: `large_${i}`, at: daysAgo(now, i % 4 ? 12 : 1), rawChunks: 200, chunkBytes: 8192 }) }
    const { paths, eventsBytes } = writeSyntheticAgentJournal(root, events())
    assert.ok(eventsBytes >= 200 * 1024 ** 2)
    const generatedMs = performance.now() - began, verifyAt = performance.now()
    const before = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, { createdAt: new Date(now).toISOString() })
    const counts = new Map([...before.verifiedRead!.index.summaries.values()].map(row => [row.runId, row.eventCount]))
    assert.equal(counts.size, 48)
    const verifyMs = performance.now() - verifyAt, rssBefore = process.memoryUsage().rss, compactAt = performance.now()
    const result = runCodevalancheAgentJournalCompaction({ rootDir: root, nowMs: now, force: true, readFreeBytes: () => 1024 ** 4 })
    const compactMs = performance.now() - compactAt, growthMiB = Math.round((process.resourceUsage().maxRSS * 1024 - rssBefore) / 1024 ** 2)
    assert.equal(result.outcome, "committed", JSON.stringify(result))
    const reopenAt = performance.now()
    const after = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, { createdAt: new Date(now).toISOString() })
    assert.deepEqual(new Map([...after.verifiedRead!.index.summaries.values()].map(row => [row.runId, row.eventCount])), counts)
    assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).verified, true)
    t.diagnostic(JSON.stringify({ journalMiB: Math.round(eventsBytes / 1024 ** 2), generatedMs: Math.round(generatedMs), verifyMs: Math.round(verifyMs), compactMs: Math.round(compactMs), reopenAndAuditMs: Math.round(performance.now() - reopenAt), peakGrowthMiB: growthMiB, remainingMiB: Math.round(result.afterBytes! / 1024 ** 2) }))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("eight processes append to one real journal without losing or interleaving run sequences", { timeout: 120_000 }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "journal-stress-append-"))
  try {
    createJsonlCodevalancheAgentEventStore({ rootDir: root, leaseOwnerId: "bootstrap", createdAt: "2026-10-18T08:00:00.000Z" })
    const began = performance.now()
    const settled = await Promise.allSettled(Array.from({ length: 8 }, async (_, i) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", "tests/fixtures/security-concurrent-journal-writer.mts", root, `concurrent_${i}`], { windowsHide: true, env: process.env })
      let out = "", err = ""
      child.stdout.on("data", b => { out += b }); child.stderr.on("data", b => { err += b })
      const [code] = await once(child, "exit")
      assert.equal(code, 0, err)
      return JSON.parse(out.trim()) as { runId: string; events: number; ms: number }
    }))
    const results = settled.map(r => { if (r.status === "rejected") throw r.reason; return r.value })
    const appendMs = Math.round(performance.now() - began), verifyAt = performance.now()
    const read = readCodevalancheAgentDurableEvents(root)
    assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).verified, true)
    assert.equal(read.events.length, results.reduce((n, r) => n + r.events, 0))
    for (const row of results) assert.deepEqual(read.events.filter(e => e.runId === row.runId).map(e => e.seq), Array.from({ length: row.events }, (_, i) => i + 1))
    t.diagnostic(JSON.stringify({ writers: 8, events: read.events.length, appendMs, verifyMs: Math.round(performance.now() - verifyAt), writerMs: results.map(r => r.ms) }))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
