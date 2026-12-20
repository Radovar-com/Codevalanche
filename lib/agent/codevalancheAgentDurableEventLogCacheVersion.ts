import fs from "node:fs"
import path from "node:path"

import type { CodevalancheAgentDurableEventLogPaths } from "./codevalancheAgentDurableEventLog.ts"

/**
 * #146 (owner, 12 Oct 2026): the journal files keep their REAL modification time.
 *
 * Up to this build every verified capture stamped `events.jsonl` and
 * `events.audit.jsonl` with a year-2000 mtime (the "seal"), so that a later
 * same-size write could never share a coarse mtime/ctime tick with the
 * verified state. It made the journal look 26 years old to Explorer, to backup
 * and sync tools, and to the owner.
 *
 * THE GENERATION COUNTER THAT REPLACES IT is the signed head. Every committed
 * change of the journal rewrites `events.head.json`: an append advances
 * `eventCount` by one and chains `lastMac`; a transaction rollback followed by a
 * different append keeps the count but changes `lastMac`; an archive compaction
 * re-signs `eventsBytes`. The head's CONTENT (not only its stat) is part of the
 * fingerprint below, and so is the anchor's, so two committed generations never
 * share a version even when the stats of the two journal files collide on a
 * coarse clock. A write that is not committed through the head -- an outside
 * same-size rewrite of a journal file landing in the same clock tick as the last
 * legitimate write -- is no longer caught by the in-memory cache; it is caught by
 * the next full verified walk (every boot without a current checkpoint, and every
 * version change), exactly like any other tamper.
 *
 * Capturing a version is therefore a pure read: no capture writes metadata, so
 * two readers of the same unchanged journal can never invalidate each other
 * (mandate 14.6), and there is no "unsealable filesystem" any more.
 */

/** `events.archive-ledger.json`: present only on a journal an archive compaction rewrote. */
export function resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths: Pick<CodevalancheAgentDurableEventLogPaths, "rootDir">): string {
  return path.join(/*turbopackIgnore: true*/ paths.rootDir, "events.archive-ledger.json")
}

/**
 * Captures the fingerprint of the artifacts a caller has just verified.
 *
 * This lives apart from the cache itself so initialization can capture the
 * version of the bytes its chain walk just read WITHOUT importing the cache --
 * the cache reads the manifest through initialization, and importing it back
 * would close a module cycle.
 *
 * The capture must happen while the caller still holds the append lock it
 * verified under. A version taken after that lock is released could describe a
 * file a second writer has already extended, which would let a cache holding
 * the pre-append lines claim to be current.
 *
 * Still typed `string | null` for the callers written against the sealed
 * capture, which could refuse; it no longer returns null.
 */
export function captureCodevalancheAgentDurableEventLogCacheVersion(
  paths: CodevalancheAgentDurableEventLogPaths,
): string | null {
  return readCodevalancheAgentDurableEventLogCommittedVersion(paths)
}

export function readCodevalancheAgentDurableEventLogCommittedVersion(paths: CodevalancheAgentDurableEventLogPaths): string {
  return readCodevalancheAgentDurableEventLogCommittedArtifacts(paths).version
}

/**
 * The committed version AND the bytes it was computed from, in one pass.
 *
 * The append path needs, under the append lock: the fingerprint (is its cache
 * still the journal?), the head and the anchor exactly as they are on disk (the
 * transaction journal's `previousHead` and the rollback copies), and the sizes
 * of `events.jsonl` and `events.audit.jsonl` (the next head's byte bounds and
 * the rollback offsets). It used to take them in separate passes over the same
 * files -- the head and the anchor were each read three times per append.
 * Nothing writes them between those passes: every writer holds
 * `events.append.lock`, which the caller holds for the whole append, so one
 * pass returns the same bytes.
 *
 * `version` is byte-for-byte what `readCodevalancheAgentDurableEventLogCommittedVersion`
 * returns, because that function is this one. The archive ledger joins it only
 * where one exists, so a journal that was never compacted keeps the exact
 * version string -- and the checkpoint -- it had before ledgers existed.
 */
export type CodevalancheAgentDurableEventLogCommittedArtifacts = {
  version: string
  /** Raw `events.head.json`, or null when the file is absent. */
  head: string | null
  /** Raw anchor file, or null when the file is absent. */
  anchor: string | null
  /** Size of `events.jsonl`; 0 when absent, as `fileSizeOrZero` answers. */
  eventsBytes: number
  /** Size of `events.audit.jsonl`; 0 when absent. */
  auditBytes: number
}

export function readCodevalancheAgentDurableEventLogCommittedArtifacts(
  paths: CodevalancheAgentDurableEventLogPaths,
): CodevalancheAgentDurableEventLogCommittedArtifacts {
  const head = readCommittedArtifact(paths.headPath)
  const anchor = readCommittedArtifact(paths.anchorPath)
  const events = readCommittedMetadata(paths.eventsPath)
  const audit = readCommittedMetadata(paths.auditPath)
  return {
    version: joinVersion([head.fingerprint, anchor.fingerprint, events.fingerprint, audit.fingerprint], readLedgerFingerprint(paths)),
    head: head.contents,
    anchor: anchor.contents,
    eventsBytes: events.size,
    auditBytes: audit.size,
  }
}

/**
 * The version a committed append leaves behind: the head and anchor it has
 * just renamed into place, plus fresh stats.
 *
 * Equivalent to `readCodevalancheAgentDurableEventLogCommittedArtifacts(paths)`
 * taken right after the append, minus the head and anchor CONTENTS: they are
 * the bytes this append wrote, handed in instead of read back. Each file is
 * still stat'ed on disk, so the fingerprint carries the inode and times the
 * rename produced. Were anything else to rewrite either file, the next
 * coherence check reads the real bytes, sees a different version and
 * re-verifies the whole chain -- the strict direction.
 *
 * The sizes come from the same stats the fingerprint uses. `version` is never
 * null any more (see the module comment); the type keeps the old shape.
 */
export function captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend(
  paths: CodevalancheAgentDurableEventLogPaths,
  written: { head: string; anchor: string },
): { version: string | null; eventsBytes: number; auditBytes: number } {
  const events = readCommittedMetadata(paths.eventsPath)
  const audit = readCommittedMetadata(paths.auditPath)
  const known = (filePath: string, contents: string) => {
    if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) return "missing"
    return `${statFingerprint(fs.statSync(/*turbopackIgnore: true*/ filePath, { bigint: true }))}:${contents}`
  }
  return {
    version: joinVersion([
      known(paths.headPath, written.head),
      known(paths.anchorPath, written.anchor),
      events.fingerprint,
      audit.fingerprint,
    ], readLedgerFingerprint(paths)),
    eventsBytes: events.size,
    auditBytes: audit.size,
  }
}

function joinVersion(parts: string[], ledger: string | null): string {
  return ledger === null ? parts.join("\u0000") : [...parts, `ledger:${ledger}`].join("\u0000")
}

/** The ledger by stat alone: it is only ever replaced by rename, together with the head. */
function readLedgerFingerprint(paths: CodevalancheAgentDurableEventLogPaths): string | null {
  const ledger = readCommittedMetadata(resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths))
  return ledger.fingerprint === "missing" ? null : ledger.fingerprint
}

function readCommittedArtifact(filePath: string): { fingerprint: string; contents: string | null } {
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) return { fingerprint: "missing", contents: null }
  const stat = fs.statSync(/*turbopackIgnore: true*/ filePath, { bigint: true })
  const contents = fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")
  return { fingerprint: `${statFingerprint(stat)}:${contents}`, contents }
}

function readCommittedMetadata(filePath: string): { fingerprint: string; size: number } {
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) return { fingerprint: "missing", size: 0 }
  const stat = fs.statSync(/*turbopackIgnore: true*/ filePath, { bigint: true })
  return { fingerprint: statFingerprint(stat), size: Number(stat.size) }
}

function statFingerprint(stat: fs.BigIntStats): string {
  return [stat.size, stat.mtimeNs, stat.ctimeNs, stat.dev, stat.ino].join(":")
}
