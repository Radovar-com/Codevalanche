/**
 * Crash-safe storage for the session snapshot.
 *
 * Two generations, `current.json` and `previous.json`, each wrapped in an
 * envelope carrying a SHA-256 over the canonical snapshot JSON. A write is
 * temp-file + fsync + rename + parent-dir fsync, so a process that dies mid-save
 * leaves either the old file or the new one -- never a half of both.
 *
 * The second generation is what makes the checksum useful. Detecting that
 * `current.json` is torn is only an improvement if there is something to fall
 * back to; otherwise the user is told "corrupt" and still loses the session.
 *
 * Nothing here throws. A recovery path that can throw is a recovery path that
 * can take the whole launch down with it, and the launch is exactly when this
 * code runs.
 */
import fs from "node:fs"
import { readFile } from "node:fs/promises"

import { withCodevalancheFileLock } from "../../agent/codevalancheFileLock.ts"
import { writeJsonFileAtomicSync } from "../workspace/workspaceAtomicWriteSync.ts"
import {
  normalizeCodevalancheSessionSnapshot,
  type CodevalancheSessionSnapshot,
  type CodevalancheSessionSnapshotDegradation,
} from "./sessionSnapshotContract.ts"

import { belongsToScope, buildEnvelope, decodeGeneration, type CodevalancheSessionSnapshotGenerationReason, type GenerationRead } from "./sessionSnapshotGeneration.ts"
import { resolveCodevalancheSessionSnapshotPaths, type CodevalancheSessionSnapshotPaths } from "./sessionRecoveryPaths.ts"
export { resolveCodevalancheSessionSnapshotPaths, type CodevalancheSessionSnapshotPaths } from "./sessionRecoveryPaths.ts"

export type CodevalancheSessionSnapshotLoad =
  | { readonly state: "empty" }
  | {
      readonly state: "loaded"
      readonly source: "current"
      readonly snapshot: CodevalancheSessionSnapshot
      readonly degraded: readonly CodevalancheSessionSnapshotDegradation[]
    }
  | {
      readonly state: "recovered"
      readonly source: "previous"
      readonly snapshot: CodevalancheSessionSnapshot
      readonly degraded: readonly CodevalancheSessionSnapshotDegradation[]
      readonly reason: `current_${CodevalancheSessionSnapshotGenerationReason}`
    }
  | {
      readonly state: "corrupt"
      readonly reason: `current_${CodevalancheSessionSnapshotGenerationReason}`
      readonly previousReason: `previous_${CodevalancheSessionSnapshotGenerationReason}`
    }

export type CodevalancheSessionSnapshotSave =
  | { readonly state: "saved"; readonly revision: number; readonly savedAt: string }
  /** `earlierRun`: written before the app started, so the window that wrote it is gone. */
  | { readonly state: "conflict"; readonly stored: CodevalancheSessionSnapshot; readonly earlierRun?: boolean }
  | { readonly state: "stale"; readonly stored: CodevalancheSessionSnapshot }
  | { readonly state: "failed"; readonly reason: string }

/** The record a window was shown and claims. It holds for exactly that writer and revision. */
export type CodevalancheSessionTakeOver = Pick<CodevalancheSessionSnapshot, "writerId" | "revision">

export type CodevalancheSessionSnapshotStore = {
  /** A record another writer holds is replaced only when `takeOver` names it. */
  save(snapshot: CodevalancheSessionSnapshot, takeOver?: CodevalancheSessionTakeOver): CodevalancheSessionSnapshotSave
  load(): CodevalancheSessionSnapshotLoad
  clear(): void
  readonly paths: CodevalancheSessionSnapshotPaths
}

export function createCodevalancheSessionSnapshotStore(input: {
  rootDir: string
  /**
   * The active profile. Every profile shares one recovery root, so a scoped
   * store reads a generation written by another tenant as ABSENT (never as
   * another account's project pointer) and stamps its own tenant on every
   * write. Unscoped stores keep the pre-profile behaviour.
   */
  tenantId?: string | null
  /** Injectable so a test can pin what a disk that refuses writes actually does. */
  writeJsonFileAtomic?: (filePath: string, value: unknown) => void
  lockTimeoutMs?: number
}): CodevalancheSessionSnapshotStore & { loadAsync(): Promise<CodevalancheSessionSnapshotLoad> } {
  const paths = resolveCodevalancheSessionSnapshotPaths(input.rootDir)
  const writeJson = input.writeJsonFileAtomic ?? writeJsonFileAtomicSync
  const scopeTenantId = input.tenantId?.trim() || null

  function scopeGeneration(generation: GenerationRead): GenerationRead {
    if (generation.ok && !belongsToScope(generation.snapshot, scopeTenantId)) return { ok: false, reason: "missing" }
    return generation
  }

  function save(input_: CodevalancheSessionSnapshot, takeOver?: CodevalancheSessionTakeOver): CodevalancheSessionSnapshotSave {
    // A scoped store writes the active tenant, whatever the caller carried.
    const snapshot: CodevalancheSessionSnapshot = scopeTenantId ? { ...input_, tenantId: scopeTenantId } : input_
    // Refuse an untrustworthy snapshot before it reaches the disk, so the
    // fail-closed decode rule is not something the caller can route around by
    // writing first and reading later.
    const decoded = normalizeCodevalancheSessionSnapshot(snapshot)
    if (!decoded.ok) return { state: "failed", reason: decoded.reason }

    try {
      return withCodevalancheFileLock({
        lockPath: paths.lock,
        timeoutMs: input.lockTimeoutMs ?? 2_000,
        onHeld: "codevalanche_session_snapshot_lock_held",
        fn: () => {
          const stored = readGeneration(paths.current)
          if (stored.ok && !belongsToScope(stored.snapshot, scopeTenantId)) {
            // Another profile's session: not ours to order against, and not
            // ours to destroy either. It rotates to the previous generation
            // where that profile finds it again on its next launch.
            writeJson(paths.previous, buildEnvelope(stored.snapshot))
          } else {
            // When the current generation is unreadable, the previous one is
            // what load() recovered and what the user is looking at. It stays
            // the ordering authority: a late flush from before the damage must
            // not become the newest session just because current is gone.
            const authority = stored.ok ? stored : scopeGeneration(readGeneration(paths.previous))
            if (!authority.ok) {
              writeJson(paths.current, buildEnvelope(snapshot))
              return { state: "saved", revision: snapshot.revision, savedAt: snapshot.savedAt } as const
            }
            // Ownership is asked before ordering. A revision number only orders
            // writes that came from the same writer; comparing it across two
            // writers would let one window silently overwrite the other's
            // session just because its own counter happened to be higher.
            const sameWriter = authority.snapshot.writerId === snapshot.writerId
            const claimed = takeOver?.writerId === authority.snapshot.writerId && takeOver.revision === authority.snapshot.revision
            if (authority.snapshot.revision >= snapshot.revision || !(sameWriter || claimed)) {
              // Behind our own record is a late flush to drop; behind someone
              // else's is two sessions racing, which only the user can settle.
              return sameWriter
                ? ({ state: "stale", stored: authority.snapshot } as const)
                : ({ state: "conflict", stored: authority.snapshot } as const)
            }
            // Reaching here means the incoming revision is strictly ahead: our
            // own next write, or the deliberate takeover, which names the
            // record its window was shown.
            //
            // Rotate before overwriting. If the machine dies between these two
            // writes the worst case is two copies of the same generation, which
            // loads cleanly, rather than no readable copy at all.
            // A recovered previous generation is already in place.
            if (stored.ok) writeJson(paths.previous, buildEnvelope(stored.snapshot))
          }
          writeJson(paths.current, buildEnvelope(snapshot))
          return { state: "saved", revision: snapshot.revision, savedAt: snapshot.savedAt } as const
        },
      })
    } catch (error) {
      return { state: "failed", reason: describeError(error) }
    }
  }

  function load(): CodevalancheSessionSnapshotLoad {
    const current = scopeGeneration(readGeneration(paths.current))
    if (current.ok) return loadedCurrent(current)
    return loadFromPrevious(current.reason, scopeGeneration(readGeneration(paths.previous)))
  }

  async function loadAsync(): Promise<CodevalancheSessionSnapshotLoad> {
    const current = scopeGeneration(await readGenerationAsync(paths.current))
    if (current.ok) return loadedCurrent(current)
    return loadFromPrevious(current.reason, scopeGeneration(await readGenerationAsync(paths.previous)))
  }

  function clear(): void {
    for (const target of [paths.current, paths.previous]) {
      try {
        fs.rmSync(target, { force: true })
      } catch {
        // A session record that will not delete is not a reason to fail the
        // caller; the next save overwrites it anyway.
      }
    }
  }

  return { save, load, loadAsync, clear, paths }
}

function loadedCurrent(current: Extract<GenerationRead, { ok: true }>): CodevalancheSessionSnapshotLoad {
  return { state: "loaded", source: "current", snapshot: current.snapshot, degraded: current.degraded }
}

function loadFromPrevious(
  currentReason: CodevalancheSessionSnapshotGenerationReason,
  previous: GenerationRead,
): CodevalancheSessionSnapshotLoad {
  if (previous.ok) {
    return {
      state: "recovered",
      source: "previous",
      snapshot: previous.snapshot,
      degraded: previous.degraded,
      reason: `current_${currentReason}`,
    }
  }
  // Both generations absent is an untouched profile, not damage.
  if (currentReason === "missing" && previous.reason === "missing") return { state: "empty" }
  return {
    state: "corrupt",
    reason: `current_${currentReason}`,
    previousReason: `previous_${previous.reason}`,
  }
}

function readGeneration(filePath: string): GenerationRead {
  let raw: string
  try {
    raw = fs.readFileSync(filePath, "utf8")
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" }
  }
  return decodeGeneration(raw)
}

async function readGenerationAsync(filePath: string): Promise<GenerationRead> {
  try {
    return decodeGeneration(await readFile(/*turbopackIgnore: true*/ filePath, "utf8"))
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" }
  }
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = error && typeof error === "object" && "code" in error ? error.code : null
  return code === "ENOSPC" && !message.includes("ENOSPC") ? `ENOSPC: ${message}` : message
}
