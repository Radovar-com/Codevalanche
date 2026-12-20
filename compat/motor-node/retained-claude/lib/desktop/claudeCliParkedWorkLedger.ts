/**
 * #171 (13 Oct 2026): THE BACKGROUND WORK A KEPT CLAUDE PROCESS CARRIES, AND
 * WHAT HAPPENED TO IT WHEN THE APP WENT AWAY.
 *
 * A Claude run that ends with live background work parks its child
 * (claudeCliBackgroundWorkLifecycle.ts): the run is finished, its worker lease
 * is released, and the child lives inside this process for as long as its work
 * does. Proved on the reference profile: run_552 left a parked claude with one
 * pending background task, the app restarted for an update, and the task was
 * gone -- no drain, no `child.exited`, nothing in the conversation. Two things
 * were missing, and both live here:
 *
 *   - THIS process's count of parked children, which the update census adds to
 *     its live workers: an update that waits for a quiet moment waits for them,
 *     and the restart dialog counts them as work it would stop;
 *   - a durable record per parked child (`<userData>/claude-parked-work/`),
 *     written when it is parked and removed when the park ends (adopted, drained,
 *     exited, retired). A record the NEXT process finds, owned by a process that
 *     is gone, is background work that ended with it: the boot sweep journals
 *     `child.background_work_dropped` for its run in the run trace (where the
 *     late `child.exited` of a parked child is journaled too) and keeps the
 *     record as `dropped`, so the conversation can say so.
 *
 * Best effort and never on a run's critical path: a record that cannot be
 * written costs the notice, never the run. Records hold ids and a count only,
 * never a task's description.
 */

import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { getEnvironment } from "../../../../../lib/config/environment.ts"
import { traceCodevalancheRun } from "../../../../../lib/desktop/codevalancheDesktopRunTrace.ts"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"

type ParkedWorkTrace = (runId: string, step: string, details?: Record<string, string | number | boolean | null>) => void

export type ClaudeCliParkedWork = {
  readonly sessionId: string
  readonly runId: string
  readonly workspaceId: string | null
  readonly conversationId: string | null
  readonly taskCount: number
}

type ParkedWorkRecord = ClaudeCliParkedWork & {
  readonly v: 1
  readonly state: "parked" | "dropped"
  readonly ownerPid: number
  readonly ownerToken: string
  readonly parkedAt: string
  readonly droppedAt: string | null
}

const CLAUDE_CLI_PARKED_WORK_DIRECTORY = "claude-parked-work"
/** Dropped records kept for the conversations to read; older ones are removed by the sweep. */
export const CLAUDE_CLI_DROPPED_WORK_KEPT = 32

const PARKED_CELL = Symbol.for("codevalanche.desktop.claudeCli.parkedWork.v1")
const OWNER_CELL = Symbol.for("codevalanche.desktop.claudeCli.parkedWorkOwner.v1")

/** Session id -> when its child was parked and how much work it carries; one map per process, whichever chunk asks. */
function parked(): Map<string, { parkedAt: string; taskCount: number }> {
  const cell = globalThis as typeof globalThis & { [PARKED_CELL]?: Map<string, { parkedAt: string; taskCount: number }> }
  cell[PARKED_CELL] ??= new Map()
  return cell[PARKED_CELL]
}

/** This process's identity on its records: one per process, whichever chunk asks. */
function ownerToken(): string {
  const cell = globalThis as typeof globalThis & { [OWNER_CELL]?: string }
  cell[OWNER_CELL] ??= randomUUID()
  return cell[OWNER_CELL]
}

function resolveDirectory(env: NodeJS.ProcessEnv): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(/*turbopackIgnore: true*/ userDataDir, CLAUDE_CLI_PARKED_WORK_DIRECTORY)
}

function recordFile(directory: string, sessionId: string): string {
  // A runtime file of the profile, never part of the build: an untraced path
  // keeps Turbopack from matching every .json of the project (instrumentation
  // imports this module, and its trace manifest is capped).
  return path.join(/*turbopackIgnore: true*/ directory, `${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 40)}.json`)
}

function writeRecord(file: string, record: ParkedWorkRecord): void {
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(record))
  fs.renameSync(temporary, file)
}

function readRecord(file: string): ParkedWorkRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ParkedWorkRecord> | null
    if (!value || value.v !== 1 || (value.state !== "parked" && value.state !== "dropped")) return null
    if (typeof value.sessionId !== "string" || typeof value.runId !== "string" || !value.runId) return null
    if (typeof value.ownerToken !== "string" || !Number.isSafeInteger(value.ownerPid) || !Number.isSafeInteger(value.taskCount)) return null
    return {
      v: 1,
      state: value.state,
      sessionId: value.sessionId,
      runId: value.runId,
      workspaceId: typeof value.workspaceId === "string" ? value.workspaceId : null,
      conversationId: typeof value.conversationId === "string" ? value.conversationId : null,
      taskCount: Math.max(0, value.taskCount!),
      ownerPid: value.ownerPid!,
      ownerToken: value.ownerToken,
      parkedAt: typeof value.parkedAt === "string" ? value.parkedAt : "",
      droppedAt: typeof value.droppedAt === "string" ? value.droppedAt : null,
    }
  } catch {
    return null
  }
}

function listRecords(directory: string): Array<{ file: string; record: ParkedWorkRecord }> {
  let names: string[]
  try {
    names = fs.readdirSync(directory).filter((name) => /^[a-f0-9]{40}\.json$/u.test(name))
  } catch {
    return []
  }
  const records: Array<{ file: string; record: ParkedWorkRecord }> = []
  for (const name of names) {
    const file = path.join(/*turbopackIgnore: true*/ directory, name)
    const record = readRecord(file)
    if (record) records.push({ file, record })
  }
  return records
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * A parked record whose process is gone: its child ended with it. A record of
 * another LIVE process (a second app on the same profile) is that process's;
 * it is never called dropped from here.
 */
function endedWithItsProcess(record: ParkedWorkRecord, isAlive: (pid: number) => boolean): boolean {
  if (record.state !== "parked" || record.ownerToken === ownerToken()) return false
  return record.ownerPid === process.pid || !isAlive(record.ownerPid)
}

/** A child was parked, or the background work it carries changed: this process holds it. */
export function noteClaudeCliParkedWork(work: ClaudeCliParkedWork, env: NodeJS.ProcessEnv = getEnvironment()): void {
  const parkedAt = parked().get(work.sessionId)?.parkedAt ?? new Date().toISOString()
  parked().set(work.sessionId, { parkedAt, taskCount: work.taskCount })
  const directory = resolveDirectory(env)
  if (!directory) return
  try {
    fs.mkdirSync(directory, { recursive: true })
    writeRecord(recordFile(directory, work.sessionId), {
      v: 1, state: "parked", sessionId: work.sessionId, runId: work.runId, workspaceId: work.workspaceId,
      conversationId: work.conversationId, taskCount: work.taskCount, ownerPid: process.pid, ownerToken: ownerToken(),
      parkedAt, droppedAt: null,
    })
  } catch {
    // The notice after a restart is lost; the parked child is not.
    reportLegacyClaudeFailure("parked-work-record-write")
  }
}

/** The park ended (adopted, drained, exited or retired): nothing of it can be dropped any more. */
export function forgetClaudeCliParkedWork(sessionId: string, env: NodeJS.ProcessEnv = getEnvironment()): void {
  if (!parked().delete(sessionId)) return
  const directory = resolveDirectory(env)
  if (!directory) return
  const file = recordFile(directory, sessionId)
  const record = readRecord(file)
  if (record && record.ownerToken !== ownerToken()) return
  try { fs.rmSync(file, { force: true }) } catch {
    // The next sweep finds it still owned by a live process.
    reportLegacyClaudeFailure("parked-work-record-forget")
  }
}

/**
 * The update census: kept Claude children of THIS process that still carry
 * background work, each one live work an update would stop. A child whose work
 * is gone is ending by itself (stdin closed, see the lifecycle).
 */
export function countClaudeCliParkedWork(): number {
  let count = 0
  for (const work of parked().values()) if (work.taskCount > 0) count += 1
  return count
}

/**
 * At boot: every parked record whose process is gone is background work that
 * ended with that process. Journaled once, as `child.background_work_dropped`
 * on the run that parked it, and kept as `dropped` for its conversation; only
 * the newest {@link CLAUDE_CLI_DROPPED_WORK_KEPT} dropped records stay.
 */
export function settleClaudeCliParkedWorkOfEndedProcesses(input: {
  trace?: ParkedWorkTrace
  isProcessAlive?: (pid: number) => boolean
  env?: NodeJS.ProcessEnv
} = {}): { dropped: number } {
  const directory = resolveDirectory(input.env ?? getEnvironment())
  if (!directory) return { dropped: 0 }
  const trace = input.trace ?? traceCodevalancheRun
  const isAlive = input.isProcessAlive ?? isProcessAlive
  let dropped = 0
  const kept: Array<{ file: string; droppedAt: string }> = []
  for (const { file, record } of listRecords(directory)) {
    if (record.state === "dropped") {
      kept.push({ file, droppedAt: record.droppedAt ?? "" })
      continue
    }
    if (!endedWithItsProcess(record, isAlive)) continue
    if (record.taskCount <= 0) {
      // Its work had already ended; the child was closing by itself. Nothing was dropped.
      try { fs.rmSync(file, { force: true }) } catch {
        // The next sweep can remove it.
        reportLegacyClaudeFailure("parked-work-ended-record-remove")
      }
      continue
    }
    const droppedAt = new Date().toISOString()
    try {
      writeRecord(file, { ...record, state: "dropped", droppedAt })
    } catch {
      continue
    }
    dropped += 1
    kept.push({ file, droppedAt })
    trace(record.runId, "child.background_work_dropped", { taskCount: record.taskCount, reason: "process_ended" })
  }
  kept.sort((left, right) => right.droppedAt.localeCompare(left.droppedAt))
  for (const { file } of kept.slice(CLAUDE_CLI_DROPPED_WORK_KEPT)) {
    try { fs.rmSync(file, { force: true }) } catch {
      // The next sweep will reapply the bound.
      reportLegacyClaudeFailure("parked-work-retention-record-remove")
    }
  }
  return { dropped }
}

/**
 * For the conversation's view: the newest background work of this
 * conversation that ended with a process that is gone (already swept, or not
 * yet), or null.
 */
export function readClaudeCliConversationDroppedWork(input: {
  workspaceId: string
  conversationId: string
  isProcessAlive?: (pid: number) => boolean
  env?: NodeJS.ProcessEnv
}): { runId: string; taskCount: number } | null {
  const directory = resolveDirectory(input.env ?? getEnvironment())
  if (!directory) return null
  const isAlive = input.isProcessAlive ?? isProcessAlive
  let newest: { record: ParkedWorkRecord; at: string } | null = null
  for (const { record } of listRecords(directory)) {
    if (record.workspaceId !== input.workspaceId || record.conversationId !== input.conversationId) continue
    if (record.state !== "dropped" && !endedWithItsProcess(record, isAlive)) continue
    const at = record.droppedAt ?? record.parkedAt
    if (!newest || at > newest.at) newest = { record, at }
  }
  return newest && newest.record.taskCount > 0 ? { runId: newest.record.runId, taskCount: newest.record.taskCount } : null
}
