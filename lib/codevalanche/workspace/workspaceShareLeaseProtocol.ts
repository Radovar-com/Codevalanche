import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export const AGENT_TOOL_HISTORY_SHARE_LEASE_POLICY =
  "workspace-agent-tool-history-share-lease-v1" as const
export const WORKSPACE_SHARE_LEASE_SCHEMA = "codevalanche.share-lease/v1" as const

const WORKSPACE_AGENT_TOOL_HISTORY_RESOURCE = "workspace-agent-tool-history" as const
const MAX_PROTOCOL_BYTES = 4_096
const SHA256_PATTERN = /^[a-f0-9]{64}$/u

type WorkspaceShareLeaseProtocolDocument = {
  schema: typeof WORKSPACE_SHARE_LEASE_SCHEMA
  resource: typeof WORKSPACE_AGENT_TOOL_HISTORY_RESOURCE
  targetPathSha256: string
  anchorIdentitySha256: string
}

export function buildWorkspaceShareLeasePaths(targetPath: string) {
  const target = path.resolve(targetPath)
  const lockPath = `${target}.lock`
  return {
    targetPath: target,
    lockPath,
    protocolPath: path.join(lockPath, "protocol.json"),
    anchorPath: path.join(lockPath, "anchor"),
  }
}

/**
 * Raw legacy/recovery writers may run only before permanent-family cutover.
 * An absent marker means the family is still legacy. Any present marker is
 * either a valid active cutover (refuse) or malformed evidence (also refuse).
 */
export function assertRawWriterAllowedBeforeShareLeaseCutover(targetPath: string): void {
  const paths = buildWorkspaceShareLeasePaths(targetPath)
  const protocol = readProtocolIfPresent(paths)
  if (protocol === null) return
  if (!isProtocolDocument(protocol, paths.targetPath)) {
    throw new Error("workspace_share_lease_marker_invalid")
  }
  assertImmutableAnchor(paths.anchorPath)
  throw new Error("workspace_share_lease_cutover_active")
}

function readProtocolIfPresent(
  paths: ReturnType<typeof buildWorkspaceShareLeasePaths>,
): unknown | null {
  let lockStats: fs.Stats
  let protocolStats: fs.Stats
  try {
    lockStats = fs.lstatSync(/*turbopackIgnore: true*/ paths.lockPath)
    protocolStats = fs.lstatSync(/*turbopackIgnore: true*/ paths.protocolPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new Error("workspace_share_lease_marker_invalid", { cause: error })
  }
  if (lockStats.isSymbolicLink() || !lockStats.isDirectory()
    || protocolStats.isSymbolicLink() || !protocolStats.isFile()
    || protocolStats.size <= 0 || protocolStats.size > MAX_PROTOCOL_BYTES) {
    throw new Error("workspace_share_lease_marker_invalid")
  }
  try {
    return JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ paths.protocolPath, "utf8"))
  } catch (error) {
    throw new Error("workspace_share_lease_marker_invalid", { cause: error })
  }
}

function isProtocolDocument(
  value: unknown,
  targetPath: string,
): value is WorkspaceShareLeaseProtocolDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  if (keys.join("\0") !== [
    "anchorIdentitySha256",
    "resource",
    "schema",
    "targetPathSha256",
  ].join("\0")) return false
  return record.schema === WORKSPACE_SHARE_LEASE_SCHEMA
    && record.resource === WORKSPACE_AGENT_TOOL_HISTORY_RESOURCE
    && typeof record.targetPathSha256 === "string"
    && record.targetPathSha256 === sha256(path.resolve(targetPath))
    && typeof record.anchorIdentitySha256 === "string"
    && SHA256_PATTERN.test(record.anchorIdentitySha256)
}

function assertImmutableAnchor(anchorPath: string) {
  let stats: fs.Stats
  try {
    stats = fs.lstatSync(/*turbopackIgnore: true*/ anchorPath)
  } catch (error) {
    throw new Error("workspace_share_lease_marker_invalid", { cause: error })
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
    throw new Error("workspace_share_lease_marker_invalid")
  }
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex")
}
