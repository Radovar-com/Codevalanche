import fs from "node:fs"
import path from "node:path"

import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"
import type { CodevalancheAgentLoopStreamEvent } from "./visual/agentLoopStreamEvents.ts"

// Pure path/id/stream-record helpers extracted from
// workspaceAgentLoopDriver.ts to hold the per-file line-count ratchet.
// These hold NO lifecycle/lease/liveness logic: they resolve paths,
// generate/validate driver-run ids, read+parse the JSONL stream record
// file, and classify terminal events. Conflict detection, lease grant,
// liveness writes, and active-driver global state stay in the driver.

const CODEVALANCHE_WORKSPACE_AGENT_LOOP_DRIVER_RUN_ID_RE = /^cwad_[A-Za-z0-9-]+$/
const CODEVALANCHE_WORKSPACE_AGENT_LOOP_ACTIVE_DRIVER_DIRECTORY = "active-runs"

type CodevalancheWorkspaceAgentLoopDriverRecord = {
  v: 1
  seq: number
  recordedAt: string
  event: CodevalancheAgentLoopStreamEvent
}

export type CodevalancheWorkspaceAgentLoopDriverRecordObservation =
  | Readonly<{ integrity: "valid"; records: CodevalancheWorkspaceAgentLoopDriverRecord[] }>
  | Readonly<{ integrity: "corrupt"; records: [] }>

const CODEVALANCHE_AGENT_LOOP_STREAM_EVENT_TYPES = new Set([
  "session_started",
  "intent_parsed",
  "plan_ready",
  "tool_completed",
  "operation_applied",
  "file_updated",
  "preview_rerendered",
  "assistant_delta",
  "assistant_message",
  "final_result",
  "subscription_quota_paused",
  "error",
])

export function isCodevalancheWorkspaceAgentLoopDriverRunId(value: string) {
  return CODEVALANCHE_WORKSPACE_AGENT_LOOP_DRIVER_RUN_ID_RE.test(value)
}

function assertCodevalancheWorkspaceAgentLoopDriverRunId(driverRunId: string) {
  if (!isCodevalancheWorkspaceAgentLoopDriverRunId(driverRunId)) throw new Error(`invalid_workspace_agent_driver_run_id:${driverRunId}`)
}

export function resolveCodevalancheWorkspaceAgentLoopDriverRoot(input: {
  workspaceRoot: string
  driverRunId: string
}) {
  assertCodevalancheWorkspaceAgentLoopDriverRunId(input.driverRunId)
  return resolveCodevalancheWorkspaceInternalMetadataPath(
    input.workspaceRoot,
    "agent-loop-drivers",
    input.driverRunId,
  )
}

function resolveDriverStreamPath(rootDir: string) {
  return path.join(assertCodevalancheWorkspaceAgentLoopDriverRoot(rootDir), "stream.jsonl")
}

export function resolveDriverActiveMarkerPath(rootDir: string) {
  const safeRootDir = assertCodevalancheWorkspaceAgentLoopDriverRoot(rootDir)
  return path.join(
    path.dirname(safeRootDir),
    CODEVALANCHE_WORKSPACE_AGENT_LOOP_ACTIVE_DRIVER_DIRECTORY,
    path.basename(safeRootDir),
  )
}

export function assertCodevalancheWorkspaceAgentLoopDriverRoot(rootDir: string) {
  const absoluteRoot = path.resolve(rootDir)
  const driverRunId = path.basename(absoluteRoot)
  const driverRoot = path.dirname(absoluteRoot)
  const codevalancheRoot = path.dirname(driverRoot)
  if (
    path.basename(driverRoot) !== "agent-loop-drivers" ||
    path.basename(codevalancheRoot) !== ".creator"
  ) {
    throw new Error(`invalid_workspace_agent_driver_root:${rootDir}`)
  }
  const workspaceRoot = path.dirname(codevalancheRoot)
  const expectedRoot = resolveCodevalancheWorkspaceAgentLoopDriverRoot({ workspaceRoot, driverRunId })
  if (path.resolve(expectedRoot) !== absoluteRoot) {
    throw new Error(`invalid_workspace_agent_driver_root:${rootDir}`)
  }
  return expectedRoot
}

export function isTerminalCodevalancheWorkspaceAgentLoopDriverEvent(event: CodevalancheAgentLoopStreamEvent) {
  return event.type === "final_result" || event.type === "error"
}

export function listCodevalancheWorkspaceAgentLoopActiveDriverRunIds(workspaceRoot: string) {
  const root = resolveCodevalancheWorkspaceInternalMetadataPath(
    workspaceRoot,
    "agent-loop-drivers",
    CODEVALANCHE_WORKSPACE_AGENT_LOOP_ACTIVE_DRIVER_DIRECTORY,
  )
  try {
    const stats = fs.lstatSync(/*turbopackIgnore: true*/ root)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return []
    return fs.readdirSync(/*turbopackIgnore: true*/ root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isCodevalancheWorkspaceAgentLoopDriverRunId(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

function readCodevalancheWorkspaceAgentLoopDriverRecords(input: {
  workspaceRoot: string
  driverRunId: string
}): CodevalancheWorkspaceAgentLoopDriverRecord[] {
  const streamPath = resolveDriverStreamPath(resolveCodevalancheWorkspaceAgentLoopDriverRoot(input))
  if (!fs.existsSync(/*turbopackIgnore: true*/ streamPath)) return []
  try {
    const records = fs.readFileSync(/*turbopackIgnore: true*/ streamPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown)
    if (!records.every((record, index) => isValidDriverRecord(record, index + 1))) {
      throw new Error("invalid_record")
    }
    return records as CodevalancheWorkspaceAgentLoopDriverRecord[]
  } catch {
    throw new Error(`workspace_agent_driver_stream_corrupt:${input.driverRunId}`)
  }
}

export function readContainedCodevalancheWorkspaceAgentLoopDriverRecords(input: {
  workspaceRoot: string
  driverRunId: string
}): CodevalancheWorkspaceAgentLoopDriverRecordObservation {
  try {
    return {
      integrity: "valid",
      records: readCodevalancheWorkspaceAgentLoopDriverRecords(input),
    }
  } catch {
    return { integrity: "corrupt", records: [] }
  }
}

function isValidDriverRecord(
  value: unknown,
  expectedSeq: number,
): value is CodevalancheWorkspaceAgentLoopDriverRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 4 ||
    !Object.hasOwn(record, "v") ||
    !Object.hasOwn(record, "seq") ||
    !Object.hasOwn(record, "recordedAt") ||
    !Object.hasOwn(record, "event")) return false
  if (record.v !== 1 || record.seq !== expectedSeq ||
    !isCanonicalIsoDateString(record.recordedAt)) return false
  if (!record.event || typeof record.event !== "object" || Array.isArray(record.event)) return false
  const event = record.event as Record<string, unknown>
  return Object.keys(event).length === 2 &&
    typeof event.type === "string" &&
    CODEVALANCHE_AGENT_LOOP_STREAM_EVENT_TYPES.has(event.type) &&
    !!event.data &&
    typeof event.data === "object" &&
    !Array.isArray(event.data)
}

function isCanonicalIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}
