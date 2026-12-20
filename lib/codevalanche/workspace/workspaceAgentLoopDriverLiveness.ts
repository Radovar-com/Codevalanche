import { randomUUID } from "node:crypto"
import fs from "node:fs"
import { createExclusiveFileSync, moveEntrySync } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import { readCanonicalProcessStartFingerprint } from "../../runtime/processStartIdentity.ts"
import {
  assertCodevalancheWorkspaceAgentLoopDriverRoot,
  isCodevalancheWorkspaceAgentLoopDriverRunId,
  resolveDriverActiveMarkerPath,
} from "./workspaceAgentLoopDriverPaths.ts"
import { prepareContainedWriteUnderRootSync } from "./workspaceStoreFileTree.ts"

const CODEVALANCHE_WORKSPACE_AGENT_LOOP_DRIVER_LOST_GRACE_MS = 2_000

type CodevalancheWorkspaceAgentLoopDriverLifecycle = "running" | "suspended_quota" | "terminal"
type CodevalancheWorkspaceAgentLoopDriverConcurrency =
  | "workspace_writer"
  | "read_only"
  | "native_full"

type CodevalancheWorkspaceAgentLoopDriverMetadataFields = {
  driverRunId: string
  ownerId: string
  conversationId?: string | null
  concurrency: CodevalancheWorkspaceAgentLoopDriverConcurrency
  concurrencyProtocolVersion?: 1
  processId: number
  startedAt: string
  heartbeatAt: string
  expiresAt: string
  wallClockExpiresAt: string | null
  lifecycle: CodevalancheWorkspaceAgentLoopDriverLifecycle
  terminalAt?: string
  terminalReason?: string
  suspendedAt?: string
  quotaCheckpointId?: string
  quotaResetAt?: string | null
}

export type CodevalancheWorkspaceAgentLoopDriverMetadataV1 =
  & CodevalancheWorkspaceAgentLoopDriverMetadataFields
  & {
    v: 1
    processStartFingerprint?: never
    quotaResumeFromSeq?: never
  }

type CodevalancheWorkspaceAgentLoopDriverMetadataV2 =
  & CodevalancheWorkspaceAgentLoopDriverMetadataFields
  & {
    v: 2
    processStartFingerprint: string
    quotaResumeFromSeq?: number
  }

export type CodevalancheWorkspaceAgentLoopDriverMetadata =
  | CodevalancheWorkspaceAgentLoopDriverMetadataV1
  | CodevalancheWorkspaceAgentLoopDriverMetadataV2

export type CodevalancheWorkspaceAgentLoopDriverLiveness =
  | "live"
  | "suspended"
  | "expired_owner_dead"
  | "unknown"

function readCodevalancheWorkspaceAgentLoopDriverMetadata(
  rootDir: string,
): CodevalancheWorkspaceAgentLoopDriverMetadata | null {
  const metadataPath = resolveDriverMetadataPath(assertCodevalancheWorkspaceAgentLoopDriverRoot(rootDir))
  if (!fs.existsSync(/*turbopackIgnore: true*/ metadataPath)) return null
  return JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ metadataPath, "utf8")) as CodevalancheWorkspaceAgentLoopDriverMetadata
}

/** Reads and validates durable metadata without consulting PID or process-generation probes. */
function readCodevalancheWorkspaceAgentLoopDriverValidatedMetadata(
  rootDir: string,
): CodevalancheWorkspaceAgentLoopDriverMetadata | null {
  try {
    const metadata = readCodevalancheWorkspaceAgentLoopDriverMetadata(rootDir)
    return isValidCodevalancheWorkspaceAgentLoopDriverMetadata(metadata) ? metadata : null
  } catch {
    return null
  }
}

export function writeCodevalancheWorkspaceAgentLoopDriverMetadata(input: {
  rootDir: string
  metadata: CodevalancheWorkspaceAgentLoopDriverMetadata
}) {
  const rootDir = assertCodevalancheWorkspaceAgentLoopDriverRoot(input.rootDir)
  fs.mkdirSync(/*turbopackIgnore: true*/ rootDir, { recursive: true })
  assertCodevalancheWorkspaceAgentLoopDriverRoot(rootDir)
  const markerCreated = input.metadata.lifecycle === "running"
    ? ensureDriverActiveMarker(rootDir)
    : false
  try {
    writeJsonAtomicSync(rootDir, resolveDriverMetadataPath(rootDir), input.metadata)
  } catch (error) {
    if (markerCreated) {
      try {
        removeDriverActiveMarker(rootDir)
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "workspace_agent_driver_metadata_marker_rollback_failed",
        )
      }
    }
    throw error
  }
  if (input.metadata.lifecycle !== "running") removeDriverActiveMarker(rootDir)
}

export function removeCodevalancheWorkspaceAgentLoopDriverActiveMarker(rootDir: string) {
  removeDriverActiveMarker(assertCodevalancheWorkspaceAgentLoopDriverRoot(rootDir))
}

export function readCodevalancheWorkspaceAgentLoopDriverObservation(input: {
  rootDir: string
  lostGraceMs?: number
}): {
  metadata: CodevalancheWorkspaceAgentLoopDriverMetadata | null
  liveness: CodevalancheWorkspaceAgentLoopDriverLiveness
} {
  const rootDir = assertCodevalancheWorkspaceAgentLoopDriverRoot(input.rootDir)
  const metadata = readCodevalancheWorkspaceAgentLoopDriverValidatedMetadata(rootDir)
  if (!metadata) {
    return { metadata: null, liveness: "unknown" }
  }
  return {
    metadata,
    liveness: classifyCodevalancheWorkspaceAgentLoopDriverLiveness({
      metadata,
      lostGraceMs: input.lostGraceMs ?? CODEVALANCHE_WORKSPACE_AGENT_LOOP_DRIVER_LOST_GRACE_MS,
      nowMs: Date.now(),
      isProcessAlive,
      readProcessStartFingerprint: readCanonicalProcessStartFingerprint,
    }),
  }
}

export function classifyCodevalancheWorkspaceAgentLoopDriverLiveness(input: {
  metadata: CodevalancheWorkspaceAgentLoopDriverMetadata
  lostGraceMs: number
  nowMs: number
  isProcessAlive: (pid: number) => boolean
  readProcessStartFingerprint: (pid: number) => string | null
}): CodevalancheWorkspaceAgentLoopDriverLiveness {
  if (!Number.isSafeInteger(input.lostGraceMs) || input.lostGraceMs < 0) return "unknown"
  if (!isValidCodevalancheWorkspaceAgentLoopDriverMetadata(input.metadata)) return "unknown"
  if (input.metadata.lifecycle === "suspended_quota") return "suspended"
  if (input.metadata.lifecycle !== "running") return "unknown"

  const expiresAtMs = Date.parse(input.metadata.expiresAt)
  if (expiresAtMs + input.lostGraceMs > input.nowMs) return "live"

  let processAlive: boolean
  try {
    processAlive = input.isProcessAlive(input.metadata.processId)
  } catch {
    return "unknown"
  }
  if (!processAlive) return "expired_owner_dead"
  if (input.metadata.v === 1) return "unknown"

  let observedFingerprint: string | null
  try {
    observedFingerprint = input.readProcessStartFingerprint(input.metadata.processId)
  } catch {
    return "unknown"
  }
  if (!isLowercaseProcessStartFingerprint(observedFingerprint)) return "unknown"
  return observedFingerprint === input.metadata.processStartFingerprint ? "live" : "expired_owner_dead"
}

export function addMsIso(iso: string, ms: number) {
  const start = Date.parse(iso)
  return new Date((Number.isFinite(start) ? start : Date.now()) + ms).toISOString()
}

function resolveDriverMetadataPath(rootDir: string) {
  return path.join(rootDir, "driver.json")
}

function ensureDriverActiveMarker(rootDir: string) {
  const markerPath = resolveDriverActiveMarkerPath(rootDir)
  assertDriverActiveMarkerRoot(markerPath, true)
  // The root arrives re-proven, but the LEAF was never checked: a symlink at
  // the marker name redirects the write. Re-derive containment at the write.
  // The marker is a SIBLING of the driver root (active-runs/<id>), so the
  // re-check root is the marker's own parent — the directory the assert above
  // just created and lstat-verified — not the driver root it stands beside.
  const containedMarkerPath = prepareContainedWriteUnderRootSync({
    containmentRoot: path.dirname(markerPath),
    filePath: markerPath,
    refusalLabel: "Agent loop driver active marker",
    createParentDirectory: false,
  })
  try {
    createExclusiveFileSync(/*turbopackIgnore: true*/ containedMarkerPath, "")
    return true
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "EEXIST") throw error
    const markerStats = fs.lstatSync(/*turbopackIgnore: true*/ markerPath)
    if (markerStats.isSymbolicLink() || !markerStats.isFile()) {
      throw new Error("workspace_agent_driver_active_marker_invalid")
    }
    return false
  }
}

function removeDriverActiveMarker(rootDir: string) {
  const markerPath = resolveDriverActiveMarkerPath(rootDir)
  if (!assertDriverActiveMarkerRoot(markerPath, false)) return
  try {
    const markerStats = fs.lstatSync(/*turbopackIgnore: true*/ markerPath)
    if (markerStats.isSymbolicLink() || !markerStats.isFile()) {
      throw new Error("workspace_agent_driver_active_marker_invalid")
    }
    fs.unlinkSync(/*turbopackIgnore: true*/ markerPath)
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "ENOENT") throw error
  }
}

function assertDriverActiveMarkerRoot(markerPath: string, create: boolean) {
  const markerRoot = path.dirname(markerPath)
  if (create) fs.mkdirSync(/*turbopackIgnore: true*/ markerRoot, { recursive: true })
  let markerRootStats: fs.Stats
  try {
    markerRootStats = fs.lstatSync(/*turbopackIgnore: true*/ markerRoot)
  } catch (error) {
    if (!create && (error as { code?: unknown })?.code === "ENOENT") return false
    throw error
  }
  if (markerRootStats.isSymbolicLink() || !markerRootStats.isDirectory()) {
    throw new Error("workspace_agent_driver_active_marker_root_invalid")
  }
  return true
}

function writeJsonAtomicSync(rootDir: string, filePath: string, value: unknown) {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  // Re-check containment immediately before the temp write and again before
  // the rename: the driver root is re-proven upstream, but the leaf join was
  // unchecked, and a junction can land between the two side effects.
  const containedTempPath = prepareContainedWriteUnderRootSync({
    containmentRoot: rootDir,
    filePath: tempPath,
    refusalLabel: "Agent loop driver record temp file",
    createParentDirectory: false,
  })
  try {
    createExclusiveFileSync(/*turbopackIgnore: true*/ containedTempPath, `${JSON.stringify(value, null, 2)}\n`)
    const containedFilePath = prepareContainedWriteUnderRootSync({
      containmentRoot: rootDir,
      filePath,
      refusalLabel: "Agent loop driver record",
      createParentDirectory: false,
    })
    moveEntrySync(containedTempPath, containedFilePath)
  } finally {
    fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
  }
}

function isProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    if (code === "EPERM") return true
    if (code === "ESRCH") return false
    throw error
  }
}

function isValidCodevalancheWorkspaceAgentLoopDriverMetadata(
  value: unknown,
): value is CodevalancheWorkspaceAgentLoopDriverMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const metadata = value as Record<string, unknown>

  if (Object.keys(metadata).some((key) => !CODEVALANCHE_WORKSPACE_AGENT_LOOP_DRIVER_METADATA_KEYS.has(key))) {
    return false
  }

  if (metadata.v !== 1 && metadata.v !== 2) return false
  const hasProcessStartFingerprint = Object.hasOwn(metadata, "processStartFingerprint")
  if (metadata.v === 1 && hasProcessStartFingerprint) return false
  if (metadata.v === 2 &&
    (!hasProcessStartFingerprint || !isLowercaseProcessStartFingerprint(metadata.processStartFingerprint))) {
    return false
  }
  const hasQuotaResumeFromSeq = Object.hasOwn(metadata, "quotaResumeFromSeq")
  if (metadata.v === 1 && hasQuotaResumeFromSeq) return false
  if (metadata.v === 2 && hasQuotaResumeFromSeq &&
    (typeof metadata.quotaResumeFromSeq !== "number" ||
      !Number.isSafeInteger(metadata.quotaResumeFromSeq) || metadata.quotaResumeFromSeq <= 0)) {
    return false
  }

  if (metadata.lifecycle !== "running" &&
    metadata.lifecycle !== "suspended_quota" &&
    metadata.lifecycle !== "terminal") {
    return false
  }
  if (typeof metadata.driverRunId !== "string" ||
    !isCodevalancheWorkspaceAgentLoopDriverRunId(metadata.driverRunId)) return false
  if (!isNonEmptyString(metadata.ownerId)) return false
  if (metadata.conversationId !== undefined && metadata.conversationId !== null &&
    !isNonEmptyString(metadata.conversationId)) return false
  if (metadata.concurrency !== "workspace_writer" &&
    metadata.concurrency !== "read_only" &&
    metadata.concurrency !== "native_full") return false
  if (Object.hasOwn(metadata, "concurrencyProtocolVersion") &&
    metadata.concurrencyProtocolVersion !== 1) return false
  if (typeof metadata.processId !== "number" ||
    !Number.isSafeInteger(metadata.processId) || metadata.processId <= 0) {
    return false
  }
  if (!isCanonicalIsoDateString(metadata.startedAt) ||
    !isCanonicalIsoDateString(metadata.heartbeatAt) ||
    !isCanonicalIsoDateString(metadata.expiresAt)) return false
  if (metadata.wallClockExpiresAt !== null &&
    !isCanonicalIsoDateString(metadata.wallClockExpiresAt)) return false

  const hasTerminalAt = Object.hasOwn(metadata, "terminalAt")
  const hasTerminalReason = Object.hasOwn(metadata, "terminalReason")
  const hasSuspendedAt = Object.hasOwn(metadata, "suspendedAt")
  const hasQuotaCheckpointId = Object.hasOwn(metadata, "quotaCheckpointId")
  const hasQuotaResetAt = Object.hasOwn(metadata, "quotaResetAt")
  const hasAnyTerminalProjection = hasTerminalAt || hasTerminalReason
  const hasAnyQuotaProjection = hasSuspendedAt || hasQuotaCheckpointId || hasQuotaResetAt

  if (metadata.lifecycle === "running") {
    if (hasAnyTerminalProjection || hasAnyQuotaProjection) return false
  } else if (metadata.lifecycle === "suspended_quota") {
    if (hasAnyTerminalProjection || !hasSuspendedAt || !hasQuotaCheckpointId || !hasQuotaResetAt) return false
    if (!isValidQuotaProjection(metadata)) return false
  } else {
    if (!hasTerminalAt || !hasTerminalReason ||
      !isCanonicalIsoDateString(metadata.terminalAt) || !isNonEmptyString(metadata.terminalReason)) return false
    if (hasAnyQuotaProjection &&
      (!hasSuspendedAt || !hasQuotaCheckpointId || !hasQuotaResetAt || !isValidQuotaProjection(metadata))) {
      return false
    }
  }
  return true
}

const CODEVALANCHE_WORKSPACE_AGENT_LOOP_DRIVER_METADATA_KEYS = new Set([
  "v",
  "driverRunId",
  "ownerId",
  "conversationId",
  "concurrency",
  "concurrencyProtocolVersion",
  "processId",
  "startedAt",
  "heartbeatAt",
  "expiresAt",
  "wallClockExpiresAt",
  "lifecycle",
  "processStartFingerprint",
  "quotaResumeFromSeq",
  "terminalAt",
  "terminalReason",
  "suspendedAt",
  "quotaCheckpointId",
  "quotaResetAt",
])

function isValidQuotaProjection(metadata: Record<string, unknown>) {
  return isCanonicalIsoDateString(metadata.suspendedAt) &&
    isNonEmptyString(metadata.quotaCheckpointId) &&
    (metadata.quotaResetAt === null || isCanonicalIsoDateString(metadata.quotaResetAt))
}

function isCanonicalIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") return false
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return false
  try {
    return new Date(timestamp).toISOString() === value
  } catch {
    return false
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isLowercaseProcessStartFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}
