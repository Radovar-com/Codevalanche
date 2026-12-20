import fs from "node:fs"
import path from "node:path"

import { verifyCodevalancheAgentDurableEventLogAuditStreaming } from "./codevalancheAgentDurableEventLogIndex.ts"
import { readCodevalancheAgentDurableEventLogManifestAtPaths } from "./codevalancheAgentDurableEventLogInitialization.ts"
import type { CodevalancheAgentDurableEventLogPaths } from "./codevalancheAgentDurableEventLog.ts"
import { withCodevalancheFileLock } from "./codevalancheFileLock.ts"

export type CodevalancheAgentDurableEventLogReplacementResult = {
  readonly removedLogId: string
  readonly removedRoot: string
  readonly preservedExternalAuditKey: boolean
}

/**
 * Explicitly retires one known signed log so the same root can be initialized
 * with a new log identity. This is intentionally not automatic cleanup:
 * callers must stop all writers and attest the exact logId being discarded.
 * A crash after root removal is retryable because the signed sibling anchor
 * still carries that same logId.
 */
export function replaceCodevalancheAgentDurableEventLogAtPaths(input: {
  readonly paths: CodevalancheAgentDurableEventLogPaths
  readonly expectedLogId: string
  readonly confirmNoLiveWriters: true
}): CodevalancheAgentDurableEventLogReplacementResult {
  const expectedLogId = input.expectedLogId.trim()
  if (!expectedLogId) throw new Error("codevalanche_agent_event_log_replacement_log_id_required")
  if (input.confirmNoLiveWriters !== true) {
    throw new Error("codevalanche_agent_event_log_replacement_requires_stopped_writers")
  }

  const orphanedAnchor = readAnchorLogId(input.paths.anchorPath)
  if (!fs.existsSync(/*turbopackIgnore: true*/ input.paths.manifestPath)) {
    if (fs.existsSync(/*turbopackIgnore: true*/ input.paths.rootDir)) {
      throw new Error("codevalanche_agent_event_log_replacement_incomplete_root")
    }
    if (!orphanedAnchor) throw new Error("codevalanche_agent_event_log_replacement_source_missing")
    if (orphanedAnchor !== expectedLogId) {
      throw new Error("codevalanche_agent_event_log_replacement_anchor_log_id_mismatch")
    }
    removeKnownAnchor(input.paths.anchorPath)
    return buildResult(input.paths, expectedLogId, false)
  }

  return withCodevalancheFileLock({
    lockPath: path.join(input.paths.rootDir, "initialize.lock"),
    onHeld: "codevalanche_agent_event_log_initialize_lock_held",
    fn: () => withCodevalancheFileLock({
      lockPath: path.join(input.paths.rootDir, "events.append.lock"),
      onHeld: "codevalanche_agent_event_log_append_lock_held",
      fn: () => {
        const manifest = readCodevalancheAgentDurableEventLogManifestAtPaths(input.paths)
        const actualLogId = manifest.audit?.logId || ""
        if (!actualLogId || actualLogId !== expectedLogId) {
          throw new Error("codevalanche_agent_event_log_replacement_manifest_log_id_mismatch")
        }
        if (readAnchorLogId(input.paths.anchorPath) !== expectedLogId) {
          throw new Error("codevalanche_agent_event_log_replacement_anchor_log_id_mismatch")
        }
        // Lot G — G2 (REL-01): streamed; the whole-file verifier is gone from the product.
        const verification = verifyCodevalancheAgentDurableEventLogAuditStreaming({
          paths: input.paths,
          manifest,
        }).verification
        if (!verification.ok || !verification.verified || verification.state !== "clean") {
          throw new Error(`codevalanche_agent_event_log_replacement_requires_clean_log:${verification.reason || verification.state}`)
        }

        const externalAuditKey = manifest.audit?.keyStorage === "external_file"
        fs.rmSync(/*turbopackIgnore: true*/ input.paths.rootDir, { recursive: true, force: true })
        removeKnownAnchor(input.paths.anchorPath)
        return buildResult(input.paths, expectedLogId, externalAuditKey)
      },
    }),
  })
}

function readAnchorLogId(anchorPath: string): string | null {
  if (!fs.existsSync(/*turbopackIgnore: true*/ anchorPath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ anchorPath, "utf8")) as { logId?: unknown }
    return typeof parsed.logId === "string" && parsed.logId.trim() ? parsed.logId.trim() : null
  } catch {
    throw new Error("codevalanche_agent_event_log_replacement_anchor_invalid")
  }
}

function removeKnownAnchor(anchorPath: string): void {
  fs.rmSync(/*turbopackIgnore: true*/ anchorPath, { force: true })
  try {
    fs.rmdirSync(path.dirname(anchorPath))
  } catch {
    // Other logs may legitimately share the anchor directory.
  }
}

function buildResult(
  paths: CodevalancheAgentDurableEventLogPaths,
  logId: string,
  preservedExternalAuditKey: boolean,
): CodevalancheAgentDurableEventLogReplacementResult {
  return {
    removedLogId: logId,
    removedRoot: paths.rootDir,
    preservedExternalAuditKey,
  }
}
