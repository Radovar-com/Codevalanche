/**
 * The single committed-state pass the durable append now takes under its lock.
 *
 * An append used to compute the committed version, then read the head, the
 * anchor and both journal sizes again for the transaction, then read the head
 * and anchor a third time to record the version it left behind. These cases
 * pin what replacing those passes with one read and the bytes the append
 * itself wrote relies on:
 *  - the committed version is byte-for-byte the formula it replaced;
 *  - the post-append capture is the version the next coherence check computes,
 *    and (#146, owner 12 Oct 2026) writes no file times: the signed head is the
 *    generation, so the files keep their real modification times;
 *  - a head or anchor rewritten behind the writer's back is a version MISMATCH,
 *    never a match (the strict direction);
 *  - the head and the anchor an append commits are the same bytes, and those
 *    bytes are `serializeCodevalancheAgentDurableEventLogHead` of the head;
 *  - one key read signs exactly what three reads signed.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEventLogManifest,
  resolveCodevalancheAgentDurableEventLogPaths,
  type CodevalancheAgentDurableEventLogPaths,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  buildCodevalancheAgentDurableEventAuditEntry,
  buildCodevalancheAgentDurableEventLogHead,
  createCodevalancheAgentDurableEventLogRecordMac,
  readCodevalancheAgentDurableEventLogAuditSecret,
  serializeCodevalancheAgentDurableEventLogHead,
  writeCodevalancheAgentDurableEventLogHeadAtomic,
} from "../../lib/agent/codevalancheAgentDurableEventLogAudit.ts"
import {
  captureCodevalancheAgentDurableEventLogCacheVersion,
  captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend,
  readCodevalancheAgentDurableEventLogCommittedArtifacts,
  readCodevalancheAgentDurableEventLogCommittedVersion,
} from "../../lib/agent/codevalancheAgentDurableEventLogCacheVersion.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

const SEAL_MS = new Date("2000-01-01T00:00:00.000Z").getTime()

function populatedJournal(label: string, events = 3): { base: string; rootDir: string; paths: CodevalancheAgentDurableEventLogPaths } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-committed-${label}-`))
  const rootDir = path.join(base, "journal")
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: "2026-10-10T09:00:00.000Z", leaseOwnerId: `owner-${label}` })
  for (let seq = 1; seq <= events; seq += 1) store.append(eventAt("run_committed", seq))
  return { base, rootDir, paths: resolveCodevalancheAgentDurableEventLogPaths(rootDir) }
}

function eventAt(runId: string, seq: number): CodevalancheAgentEvent {
  if (seq === 1) {
    return {
      v: 1,
      runId,
      seq: 1,
      ts: "2026-10-10T09:00:00.000Z",
      kind: "run.started",
      payloadV: 1,
      payload: {
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_committed", rootRef: "local:C:/repo" },
        permissionSnapshot: [],
      },
    }
  }
  return {
    v: 1,
    runId,
    seq,
    ts: `2026-10-10T09:00:${String(seq).padStart(2, "0")}.000Z`,
    kind: "tool.requested",
    payloadV: 1,
    payload: {
      toolCallId: `tool_${seq}`,
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      input: { relativePath: "app/page.tsx" },
      cancelPolicy: "boundary_only",
    },
  }
}

/** The committed-version formula exactly as it stood before the single pass replaced it. */
function previousCommittedVersionFormula(paths: CodevalancheAgentDurableEventLogPaths): string {
  const artifact = (filePath: string) => {
    if (!fs.existsSync(filePath)) return "missing"
    const stat = fs.statSync(filePath, { bigint: true })
    return [stat.size, stat.mtimeNs, stat.ctimeNs, stat.dev, stat.ino, fs.readFileSync(filePath, "utf8")].join(":")
  }
  const metadata = (filePath: string) => {
    if (!fs.existsSync(filePath)) return "missing"
    const stat = fs.statSync(filePath, { bigint: true })
    return [stat.size, stat.mtimeNs, stat.ctimeNs, stat.dev, stat.ino].join(":")
  }
  return [artifact(paths.headPath), artifact(paths.anchorPath), metadata(paths.eventsPath), metadata(paths.auditPath)].join("\u0000")
}

/** Stands in for the append's own writes: new head and anchor, one more line in each journal file. */
function writeLikeAnAppend(paths: CodevalancheAgentDurableEventLogPaths, head: string): void {
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.headPath, head)
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.anchorPath, head)
  fs.appendFileSync(paths.eventsPath, "{\"line\":\"stand-in\"}\n")
  fs.appendFileSync(paths.auditPath, "{\"line\":\"stand-in\"}\n")
}

test("the single committed pass returns the previous version formula, the raw head and anchor and both sizes", () => {
  const { base, paths } = populatedJournal("formula")
  try {
    const committed = readCodevalancheAgentDurableEventLogCommittedArtifacts(paths)
    assert.equal(committed.version, previousCommittedVersionFormula(paths))
    assert.equal(readCodevalancheAgentDurableEventLogCommittedVersion(paths), committed.version)
    assert.equal(committed.head, fs.readFileSync(paths.headPath, "utf8"))
    assert.equal(committed.anchor, fs.readFileSync(paths.anchorPath, "utf8"))
    assert.equal(committed.eventsBytes, fs.statSync(paths.eventsPath).size)
    assert.equal(committed.auditBytes, fs.statSync(paths.auditPath).size)

    // Absent artifacts answer "missing", null and 0 -- what the separate reads answered.
    fs.rmSync(paths.anchorPath)
    fs.rmSync(paths.auditPath)
    const partial = readCodevalancheAgentDurableEventLogCommittedArtifacts(paths)
    assert.equal(partial.version, previousCommittedVersionFormula(paths))
    assert.equal(partial.anchor, null)
    assert.equal(partial.auditBytes, 0)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("an append's head and anchor are the same bytes, and those bytes are the serialized head", () => {
  const { base, paths } = populatedJournal("same-bytes")
  try {
    const head = fs.readFileSync(paths.headPath, "utf8")
    assert.equal(fs.readFileSync(paths.anchorPath, "utf8"), head)
    assert.equal(serializeCodevalancheAgentDurableEventLogHead(JSON.parse(head)), head)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("the post-append capture is the version the next coherence check computes, and leaves the files' real times", () => {
  const { base, paths } = populatedJournal("capture")
  try {
    const head = serializeCodevalancheAgentDurableEventLogHead({
      ...JSON.parse(fs.readFileSync(paths.headPath, "utf8")),
      eventCount: 99,
    })
    writeLikeAnAppend(paths, head)
    const eventsMtime = fs.statSync(paths.eventsPath).mtimeMs
    const auditMtime = fs.statSync(paths.auditPath).mtimeMs
    assert.notEqual(eventsMtime, SEAL_MS, "a real write leaves the current time")

    const captured = captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend(paths, { head, anchor: head })
    // #146 (owner, 12 Oct 2026): no "year 2000" seal. The generation is the signed head.
    assert.equal(fs.statSync(paths.eventsPath).mtimeMs, eventsMtime)
    assert.equal(fs.statSync(paths.auditPath).mtimeMs, auditMtime)
    assert.equal(captured.version, readCodevalancheAgentDurableEventLogCommittedVersion(paths))
    assert.equal(captured.version, previousCommittedVersionFormula(paths))
    assert.match(captured.version ?? "", /"eventCount":\s*99/u, "the head's generation is part of the version")
    assert.equal(captureCodevalancheAgentDurableEventLogCacheVersion(paths), captured.version)
    assert.equal(captured.eventsBytes, fs.statSync(paths.eventsPath).size)
    assert.equal(captured.auditBytes, fs.statSync(paths.auditPath).size)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("a head or anchor that differs from what the append wrote is a version mismatch, never a match", () => {
  const { base, paths } = populatedJournal("strict")
  try {
    const head = fs.readFileSync(paths.headPath, "utf8")
    writeLikeAnAppend(paths, head)
    const tampered = `${head} `
    const capturedHead = captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend(paths, { head: tampered, anchor: head })
    assert.notEqual(capturedHead.version, readCodevalancheAgentDurableEventLogCommittedVersion(paths))
    const capturedAnchor = captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend(paths, { head, anchor: tampered })
    assert.notEqual(capturedAnchor.version, readCodevalancheAgentDurableEventLogCommittedVersion(paths))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("the post-append capture never writes file times, so a filesystem that refuses them still caches", () => {
  const { base, paths } = populatedJournal("unsealable")
  try {
    const head = fs.readFileSync(paths.headPath, "utf8")
    writeLikeAnAppend(paths, head)
    const target = fs as unknown as { utimesSync: typeof fs.utimesSync }
    const original = target.utimesSync
    let calls = 0
    target.utimesSync = () => {
      calls += 1
      throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" })
    }
    try {
      const captured = captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend(paths, { head, anchor: head })
      assert.equal(captured.version, readCodevalancheAgentDurableEventLogCommittedVersion(paths))
      assert.equal(captured.eventsBytes, fs.statSync(paths.eventsPath).size)
      assert.equal(captured.auditBytes, fs.statSync(paths.auditPath).size)
      assert.equal(captureCodevalancheAgentDurableEventLogCacheVersion(paths), captured.version)
      assert.equal(calls, 0)
    } finally {
      target.utimesSync = original
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("missing journal files fingerprint as missing with zero size, as the general capture answers", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-committed-missing-"))
  try {
    const paths = resolveCodevalancheAgentDurableEventLogPaths(path.join(base, "journal"))
    const head = "{\"v\":1}\n"
    writeCodevalancheAgentDurableEventLogHeadAtomic(paths.headPath, head)
    writeCodevalancheAgentDurableEventLogHeadAtomic(paths.anchorPath, head)
    const captured = captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend(paths, { head, anchor: head })
    assert.deepEqual({ eventsBytes: captured.eventsBytes, auditBytes: captured.auditBytes }, { eventsBytes: 0, auditBytes: 0 })
    assert.equal(captured.version, captureCodevalancheAgentDurableEventLogCacheVersion(paths))
    assert.equal(captured.version, previousCommittedVersionFormula(paths))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("one key read signs the audit entry, the head and a record MAC exactly as separate reads did", () => {
  const { base, rootDir, paths } = populatedJournal("one-key")
  try {
    const manifest = readCodevalancheAgentDurableEventLogManifest(rootDir)
    assert.ok(manifest.audit)
    const secret = readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, manifest.audit.keyId)
    const entryInput = { paths, manifest, event: eventAt("run_committed", 4), line: 4, previousMac: "f".repeat(64) }
    assert.deepEqual(buildCodevalancheAgentDurableEventAuditEntry({ ...entryInput, secret }), buildCodevalancheAgentDurableEventAuditEntry(entryInput))
    const headInput = { paths, manifest, eventCount: 4, lastMac: "e".repeat(64), eventsBytes: 1234, auditBytes: 567 }
    assert.deepEqual(buildCodevalancheAgentDurableEventLogHead({ ...headInput, secret }), buildCodevalancheAgentDurableEventLogHead(headInput))
    const macInput = { paths, manifest, domain: "codevalanche-test-domain", payload: { a: 1, b: [2, 3] } }
    assert.equal(createCodevalancheAgentDurableEventLogRecordMac({ ...macInput, secret }), createCodevalancheAgentDurableEventLogRecordMac(macInput))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
