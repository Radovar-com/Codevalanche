import fs from "node:fs"
import path from "node:path"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"

import { createLogger } from "../observability/logger.ts"
import {
  createCodevalancheAgentDurableEventLogRecordMac,
  verifyCodevalancheAgentDurableEventLogRecordMac,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import type {
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"
import { withCodevalancheFileLock } from "./codevalancheAgentRunLease.ts"
import { prepareContainedWriteUnderRootSync } from "../codevalanche/workspace/workspaceStoreFileTree.ts"

/**
 * #83 (owner, 11 Oct 2026): "old runs get deleted; runs close automatically
 * after 48 hours".
 *
 * Most such runs are closed through the run owner (H97, the startup
 * settlement). A few cannot be: their own log fails today's validation (a
 * legacy `tool.requested` from before `external_agent.run` stopped needing an
 * authority grant), and the append path refuses any event on a run whose log is
 * invalid. Such a run would stay non-terminal forever, and every boot would pay
 * a tenant decision for it.
 *
 * THIS FILE RETIRES THEM WITHOUT TOUCHING THE JOURNAL. The signed journal stays
 * exactly as written (the deletion law: tombstones, never rewritten history). A
 * small record next to it, MAC'd with the journal's own audit key under its own
 * domain and bound to the log's id, names each retired run AND the last `seq`
 * it had when it was retired. The active-runs projection skips a run only while
 * its summary still ends at that `seq`: any later event brings it straight back.
 *
 * FAILS OPEN. A record that is missing, unreadable, from another log, or whose
 * MAC does not verify retires nothing; the runs are listed exactly as before.
 */

const CODEVALANCHE_AGENT_RETIRED_RUNS_SCHEMA = "codevalanche.retired-runs@1"
const CODEVALANCHE_AGENT_RETIRED_RUNS_FILE = "retired-runs.json"
const CODEVALANCHE_AGENT_RETIRED_RUN_REASON = "unreadable_abandoned"
/** Far above any real backlog; the oldest entries are dropped past it. */
const CODEVALANCHE_AGENT_RETIRED_RUNS_MAX_ENTRIES = 4096

type CodevalancheAgentRetiredRunEntry = {
  readonly runId: string
  /** The run's last `seq` when it was retired. A later event un-retires it. */
  readonly lastSeq: number
  readonly lastTs: string
  readonly retiredAt: string
  readonly reason: typeof CODEVALANCHE_AGENT_RETIRED_RUN_REASON
}

/** runId -> the `lastSeq` it was retired at. */
export type CodevalancheAgentRetiredRuns = ReadonlyMap<string, number>

type RetiredRunsPayload = {
  schema: typeof CODEVALANCHE_AGENT_RETIRED_RUNS_SCHEMA
  logId: string
  entries: CodevalancheAgentRetiredRunEntry[]
}

const logger = createLogger("codevalanche.agent.retired-runs")

function resolveCodevalancheAgentRetiredRunsPath(rootDir: string): string {
  return path.join(path.resolve(rootDir), CODEVALANCHE_AGENT_RETIRED_RUNS_FILE)
}

function readEntry(value: unknown): CodevalancheAgentRetiredRunEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const entry = value as Record<string, unknown>
  if (typeof entry.runId !== "string" || !entry.runId || entry.runId.length > 200) return null
  if (typeof entry.lastSeq !== "number" || !Number.isSafeInteger(entry.lastSeq) || entry.lastSeq < 1) return null
  if (typeof entry.lastTs !== "string" || typeof entry.retiredAt !== "string") return null
  if (entry.reason !== CODEVALANCHE_AGENT_RETIRED_RUN_REASON) return null
  return {
    runId: entry.runId,
    lastSeq: entry.lastSeq,
    lastTs: entry.lastTs,
    retiredAt: entry.retiredAt,
    reason: CODEVALANCHE_AGENT_RETIRED_RUN_REASON,
  }
}

/** The verified entries, or null when the record must not be trusted. */
function parseVerifiedEntries(input: {
  text: string
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
}): CodevalancheAgentRetiredRunEntry[] | null {
  const logId = input.manifest.audit?.logId
  if (!logId) return null
  try {
    const parsed = JSON.parse(input.text) as Record<string, unknown>
    if (parsed.schema !== CODEVALANCHE_AGENT_RETIRED_RUNS_SCHEMA || parsed.logId !== logId) return null
    if (!Array.isArray(parsed.entries) || typeof parsed.mac !== "string") return null
    const entries = parsed.entries.map(readEntry)
    if (entries.some((entry) => entry === null)) return null
    const payload: RetiredRunsPayload = {
      schema: CODEVALANCHE_AGENT_RETIRED_RUNS_SCHEMA,
      logId,
      entries: entries as CodevalancheAgentRetiredRunEntry[],
    }
    return verifyCodevalancheAgentDurableEventLogRecordMac({
      paths: input.paths,
      manifest: input.manifest,
      domain: CODEVALANCHE_AGENT_RETIRED_RUNS_SCHEMA,
      payload,
      mac: parsed.mac,
    })
      ? payload.entries
      : null
  } catch {
    return null
  }
}

/**
 * The store's reader: one `stat` per call, and a read + MAC check only when the
 * record changed. Returns null when nothing is retired (or nothing may be).
 */
export function createCodevalancheAgentRetiredRunsReader(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
}): () => CodevalancheAgentRetiredRuns | null {
  const filePath = resolveCodevalancheAgentRetiredRunsPath(input.paths.rootDir)
  let key: string | null = null
  let value: CodevalancheAgentRetiredRuns | null = null
  return () => {
    if (!input.manifest.audit) return null
    let stat: fs.Stats | undefined
    try {
      stat = fs.statSync(/*turbopackIgnore: true*/ filePath, { throwIfNoEntry: false })
    } catch {
      return null
    }
    if (!stat) {
      key = null
      value = null
      return null
    }
    const next = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    if (next === key) return value
    key = next
    value = null
    let entries: CodevalancheAgentRetiredRunEntry[] | null = null
    try {
      entries = parseVerifiedEntries({ text: fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8"), ...input })
    } catch {
      entries = null
    }
    if (!entries) {
      logger.warn({ file: CODEVALANCHE_AGENT_RETIRED_RUNS_FILE }, "retired_runs_record_rejected")
      return null
    }
    value = entries.length > 0 ? new Map(entries.map((entry) => [entry.runId, entry.lastSeq])) : null
    return value
  }
}

/**
 * Adds runs to the record: under its own lock, written to a temporary file,
 * fsynced and renamed over the old one, so a crash leaves the old record or the
 * new one and never half of either. A run already retired at the same `seq` is
 * not written again, so a second boot writes nothing.
 */
export function retireCodevalancheAgentRunsAtPaths(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  entries: readonly { readonly runId: string; readonly lastSeq: number; readonly lastTs: string }[]
  now?: () => string
}): { added: number } {
  const logId = input.manifest.audit?.logId
  if (!logId) throw new Error("codevalanche_agent_retired_runs_require_signed_log")
  const filePath = resolveCodevalancheAgentRetiredRunsPath(input.paths.rootDir)
  const now = input.now ?? (() => new Date().toISOString())
  return withCodevalancheFileLock({
    lockPath: `${filePath}.lock`,
    fn: () => {
      let existing: CodevalancheAgentRetiredRunEntry[] = []
      if (fs.existsSync(/*turbopackIgnore: true*/ filePath)) {
        // A record that does not verify retires nothing today, so starting over
        // from it changes nothing a reader sees.
        existing = parseVerifiedEntries({
          text: fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8"),
          paths: input.paths,
          manifest: input.manifest,
        }) ?? []
      }
      const byRun = new Map(existing.map((entry) => [entry.runId, entry]))
      let added = 0
      for (const candidate of input.entries) {
        const entry = readEntry({
          ...candidate,
          retiredAt: now(),
          reason: CODEVALANCHE_AGENT_RETIRED_RUN_REASON,
        })
        if (!entry) throw new Error("codevalanche_agent_retired_run_entry_invalid")
        if (byRun.get(entry.runId)?.lastSeq === entry.lastSeq) continue
        byRun.delete(entry.runId)
        byRun.set(entry.runId, entry)
        added += 1
      }
      if (added === 0) return { added }
      const entries = [...byRun.values()].slice(-CODEVALANCHE_AGENT_RETIRED_RUNS_MAX_ENTRIES)
      const payload: RetiredRunsPayload = { schema: CODEVALANCHE_AGENT_RETIRED_RUNS_SCHEMA, logId, entries }
      const mac = createCodevalancheAgentDurableEventLogRecordMac({
        paths: input.paths,
        manifest: input.manifest,
        domain: CODEVALANCHE_AGENT_RETIRED_RUNS_SCHEMA,
        payload,
      })
      writeFileAtomicDurableSync(filePath, `${JSON.stringify({ ...payload, mac }, null, 2)}\n`, {
        // Containment is checked on staging and again at actual publication.
        preparePath: (candidate: string) => prepareContainedWriteUnderRootSync({
          containmentRoot: input.paths.rootDir, filePath: candidate,
          refusalLabel: "Codevalanche retired runs record", createParentDirectory: false,
        }),
      })
      return { added }
    },
  })
}
