import { readCodevalancheAgentDurableEventLogCheckpoint } from "./codevalancheAgentDurableEventLogCheckpoint.ts"
import { readCodevalancheAgentDurableEventLogCommittedVersion } from "./codevalancheAgentDurableEventLogCacheVersion.ts"
import type { CodevalancheAgentDurableEventLogAppendCache } from "./codevalancheAgentDurableEventLogCache.ts"
import type { CodevalancheAgentDurableEventLogIndex } from "./codevalancheAgentDurableEventLogIndex.ts"
import type {
  CodevalancheAgentDurableEventAuditVerification,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * A verified index a whole-journal reader may answer from instead of walking.
 *
 * WHY THIS EXISTS (#27, L-PERSIST-25S, 10 Oct 2026). The snapshot, verified-head
 * and verified-runs readers answered from the journal's checkpoint or walked the
 * whole HMAC chain. The checkpoint is written only at quiescence, so it is stale
 * for as long as ANY run is being written -- which is exactly when the turn-end
 * persist, its settlement evidence and the next run's admission ask. On the
 * owner's 256,184-event journal each walk held the sidecar's only thread for
 * ~3 s; one turn end took four of them, two concurrent writers ~25 s, and a
 * kernel-host lock release queued behind them timed out at 5 s.
 *
 * WHAT IT ANSWERS FROM. The process's own writer store (the desktop shared
 * store, and nothing else) offers its append cache here. That cache holds the
 * verified index the store itself reads and appends through: built by a full
 * verified walk or adopted from the authenticated checkpoint at open, moved one
 * committed event at a time under the append lock, and dropped on any doubt
 * (poisoned, invalidated, external key). It is used only when the journal's
 * committed-version fingerprint -- head and anchor by content, both journal
 * files by sealed metadata -- still equals the one the cache recorded for its
 * own last commit, read under the read lock the caller holds. Another writer,
 * a rollback, a replaced log or a tamper that moves that metadata is a miss,
 * and the reader walks exactly as before. It is the same freshness gate the
 * checkpoint passes and the store's own `list()` runs on every read, so this is
 * the trust level the process already serves its routes at, not a lower one.
 *
 * Not offered, nothing changes: a store that did not opt in (every test fixture,
 * every short-lived store) leaves the readers on the checkpoint and the walk.
 */
export type CodevalancheAgentDurableEventLogVerifiedIndex = {
  index: CodevalancheAgentDurableEventLogIndex
  verification: CodevalancheAgentDurableEventAuditVerification
  source: "checkpoint" | "resident"
}

const OFFERS = Symbol.for("codevalanche.agent.durableEventLog.verifiedIndexOffers.v1")
type OfferScope = typeof globalThis & {
  [OFFERS]?: Map<string, WeakRef<CodevalancheAgentDurableEventLogAppendCache>>
}

function readOffers(): Map<string, WeakRef<CodevalancheAgentDurableEventLogAppendCache>> {
  // One registry per process, not per module copy: the bundler may evaluate
  // this module more than once, and a reader must see the writer's offer.
  const scope = globalThis as OfferScope
  scope[OFFERS] ??= new Map()
  return scope[OFFERS]
}

/** The writer's offer. The last store opened on a root wins; it is held weakly. */
export function offerCodevalancheAgentDurableEventLogVerifiedIndex(
  paths: CodevalancheAgentDurableEventLogPaths,
  cache: CodevalancheAgentDurableEventLogAppendCache,
): void {
  readOffers().set(paths.rootDir, new WeakRef(cache))
}

/**
 * The resident offer when it still describes the committed journal, else the
 * authenticated checkpoint, else null (the caller walks). Call under the read
 * lock, which every writer of these artifacts holds while it writes them.
 */
export function readCodevalancheAgentDurableEventLogVerifiedIndex(
  paths: CodevalancheAgentDurableEventLogPaths,
  manifest: CodevalancheAgentDurableEventLogManifest,
): CodevalancheAgentDurableEventLogVerifiedIndex | null {
  const resident = readResidentVerifiedIndex(paths, manifest)
  if (resident) return resident
  const checkpoint = readCodevalancheAgentDurableEventLogCheckpoint(paths, manifest)
  return checkpoint ? { ...checkpoint, source: "checkpoint" } : null
}

function readResidentVerifiedIndex(
  paths: CodevalancheAgentDurableEventLogPaths,
  manifest: CodevalancheAgentDurableEventLogManifest,
): CodevalancheAgentDurableEventLogVerifiedIndex | null {
  const audit = manifest.audit
  // An external key re-verifies on every mutation by policy; the checkpoint
  // refuses it for the same reason.
  if (!audit || audit.keyStorage === "external_file") return null
  const cache = readOffers().get(paths.rootDir)?.deref()
  const index = cache?.index
  if (!cache || !index || !cache.hydrated || cache.poisoned || cache.invalidated) return null
  const count = cache.verifiedLineCount
  if (index.logId !== audit.logId || index.eventsPath !== paths.eventsPath
    || index.totalEventCount !== count || index.frontier.verifiedLineCount !== count
    || index.frontier.lastMac !== cache.lastMac || cache.lastMac === null
    || !cache.committedVersion || index.committedVersion !== cache.committedVersion
    || cache.committedVersion !== readCodevalancheAgentDurableEventLogCommittedVersion(paths)) return null
  return {
    index,
    source: "resident",
    // The verdict the append path already writes into the checkpoint from the
    // same index (codevalancheAgentDurableEventLog.ts, the quiescent write).
    verification: {
      mode: "local_hmac_sha256", ok: true, verified: true, state: "clean",
      eventCount: count, signedEventCount: count, totalCount: count,
      lastMac: cache.lastMac, reason: null,
    },
  }
}
