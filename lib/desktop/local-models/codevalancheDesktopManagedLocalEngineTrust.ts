import { statSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"

import {
  CODEVALANCHE_MANAGED_ENGINE_NAME,
  isCodevalancheManagedLocalEngineBaseUrl,
  resolveCodevalancheManagedLocalEnginePaths,
} from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import type { HealthyEngine } from "../../generated/contracts/engine-health.ts"
import type {
  CodevalancheManagedEngineLockRecord,
  CodevalancheManagedEnginePaths,
} from "../codevalancheDesktopManagedLocalEngineTypes.ts"

/**
 * The engine token travels in a custom request header on purpose. A custom
 * header cannot ride on a browser's *simple* request, so a drive-by page can
 * never forge an authorized call to the loopback engine: it would have to win a
 * CORS preflight this server never answers.
 */
export const CODEVALANCHE_MANAGED_ENGINE_TOKEN_HEADER = "x-codevalanche-engine-token"

/** The header set every in-repo caller of the managed engine must send. */
export function buildCodevalancheManagedLocalEngineAuthHeaders(token: string): Record<string, string> {
  return { [CODEVALANCHE_MANAGED_ENGINE_TOKEN_HEADER]: token }
}

export function resolveCodevalancheManagedLocalEngineLockPath(
  paths: CodevalancheManagedEnginePaths = resolveCodevalancheManagedLocalEnginePaths(),
): string {
  return path.join(paths.engineRoot, "engine.lock")
}

/**
 * Reads engine.lock strictly: every field must be present and well typed, or
 * the lock is treated as absent. A half-readable lock grants nothing.
 */
export async function readCodevalancheManagedLocalEngineLock(
  paths: CodevalancheManagedEnginePaths = resolveCodevalancheManagedLocalEnginePaths(),
): Promise<CodevalancheManagedEngineLockRecord | null> {
  const raw = await readFile(resolveCodevalancheManagedLocalEngineLockPath(paths), "utf8").catch(() => null)
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (
    !Number.isInteger(record.pid) ||
    !Number.isInteger(record.port) ||
    !Number.isInteger(record.generation) ||
    !Number.isInteger(record.processStartedAtMs) ||
    typeof record.token !== "string" || !record.token ||
    typeof record.startedAt !== "string" ||
    typeof record.engineName !== "string" ||
    typeof record.script !== "string" ||
    typeof record.executable !== "string" ||
    typeof record.executableIdentity !== "string"
  ) {
    return null
  }
  return {
    pid: record.pid as number,
    port: record.port as number,
    token: record.token,
    startedAt: record.startedAt,
    engineName: record.engineName,
    script: record.script,
    generation: record.generation as number,
    processStartedAtMs: record.processStartedAtMs as number,
    executable: record.executable,
    executableIdentity: record.executableIdentity,
  }
}

/**
 * The one place a caller obtains the token it must present. engine.lock is the
 * single source: it is written by whichever process owns the port — this one or
 * a sidecar — so there is no second answer to keep in sync. No lock, no token,
 * no call: an unauthenticated request is never attempted.
 */
export async function resolveCodevalancheManagedLocalEngineClientToken(
  paths: CodevalancheManagedEnginePaths = resolveCodevalancheManagedLocalEnginePaths(),
): Promise<string | null> {
  return (await readCodevalancheManagedLocalEngineLock(paths))?.token ?? null
}

/**
 * The auth headers for one managed-engine call, or null when no lock grants
 * them. Callers treat null as "engine unreachable" and never fall back to an
 * unauthenticated request.
 */
export async function resolveCodevalancheManagedLocalEngineAuthHeaders(
  paths: CodevalancheManagedEnginePaths = resolveCodevalancheManagedLocalEnginePaths(),
): Promise<Record<string, string> | null> {
  const token = await resolveCodevalancheManagedLocalEngineClientToken(paths)
  return token ? buildCodevalancheManagedLocalEngineAuthHeaders(token) : null
}

/**
 * Auth headers for a caller-supplied base URL.
 *
 * The token is attached only to this Codevalanche's own managed engine. A
 * user-configured endpoint that happens to speak the same protocol gets no
 * headers ({}) rather than a copy of the secret; our engine with no readable
 * lock gets null, and the caller must abandon the request rather than send it
 * unauthenticated.
 */
export async function resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl(
  baseUrl: string,
): Promise<Record<string, string> | null> {
  if (!isCodevalancheManagedLocalEngineBaseUrl(baseUrl)) return {}
  return resolveCodevalancheManagedLocalEngineAuthHeaders()
}

/**
 * Cross-checks engine.lock against a live /api/health body. Adoption is only
 * safe when the process answering on the port is the very process that wrote
 * the lock — same pid, same OS start time, same generation, same executable.
 * A reused pid, a stale lock or a restarted engine all fail here.
 *
 * Generation earns its place in that tuple as a staleness marker, nothing more:
 * it is not consulted by the request gate and it is not a replay counter. The
 * native control plane is the sole writer and advances it past a stale lock.
 */
export function isCodevalancheManagedLocalEngineHealthIdentityMatch(
  lock: CodevalancheManagedEngineLockRecord,
  health: unknown,
): boolean {
  const record = readCodevalancheManagedLocalEngineHealthDocument(health)
  if (!record) return false
  return (
    record.engineName === lock.engineName &&
    record.pid === lock.pid &&
    record.generation === lock.generation &&
    record.processStartedAtMs === lock.processStartedAtMs &&
    record.executable === lock.executable &&
    record.executableIdentity === lock.executableIdentity
  )
}

/**
 * Reads the exact identity document the managed-engine trust boundary accepts.
 * Kept pure so every implementation of the engine (TypeScript or Rust) can be
 * graded by the product reader before a lock is consulted.
 */
export function readCodevalancheManagedLocalEngineHealthDocument(
  health: unknown,
): HealthyEngine | null {
  if (!health || typeof health !== "object" || Array.isArray(health)) return null
  const record = health as Record<string, unknown>
  if (
    record.ok !== true ||
    record.engineName !== CODEVALANCHE_MANAGED_ENGINE_NAME ||
    !Number.isInteger(record.pid) ||
    (record.pid as number) <= 0 ||
    !Number.isInteger(record.generation) ||
    (record.generation as number) <= 0 ||
    !Number.isInteger(record.processStartedAtMs) ||
    (record.processStartedAtMs as number) <= 0 ||
    typeof record.executable !== "string" ||
    !record.executable.trim() ||
    typeof record.executableIdentity !== "string" ||
    !record.executableIdentity.trim()
  ) {
    return null
  }
  return {
    ok: true,
    engineName: record.engineName,
    pid: record.pid as number,
    generation: record.generation as number,
    processStartedAtMs: record.processStartedAtMs as number,
    executable: record.executable,
    executableIdentity: record.executableIdentity,
  }
}

/* ------------------------------------------------------------------------- *
 * WHO OWNS engine.lock, AND IS IT STILL ALIVE?
 *
 * WORKER2-ACCEPTANCE-E2E-20260903.md Case 4b: engine-control was killed by pid
 * with a model loaded. llama-server went with it -- no orphans -- but the
 * product then had no way back. `start_model` and `recover_runtime` both
 * answered 503 because both are MESSAGES TO THE PROCESS THAT DIED, and
 * engine.lock still named pid 39820 on port 61275 long after that pid was gone.
 * Only `restart_engine`, which the user has to choose by hand, worked.
 *
 * The missing step is deciding, from evidence, whether the lock's owner is
 * gone. That decision is here, pure, so it can be graded without a process:
 *
 *   evidence in                          verdict out
 *   -----------------------------------  ----------------------------------
 *   no readable lock                     absent          (a plain start is right)
 *   the endpoint proved it IS the owner  held            (never touch it)
 *   the owner's pid does not exist       reclaimable/owner_pid_gone
 *   the owner's binary is not this one   reclaimable/owner_start_fingerprint_mismatch
 *   anything else                        undecidable     (refuse, never guess)
 *
 * AGE IS NOT EVIDENCE and appears nowhere in that table. A lock is never stale
 * because it is old; it is stale because the process it names is provably not
 * there. An engine that is merely slow to answer, a pid this user cannot
 * inspect, and a start whose port is not listening YET all land in
 * `undecidable`, where nothing is reclaimed and nothing is spawned on top of a
 * process that may still hold the port.
 * ------------------------------------------------------------------------- */

/** Whether the OS still has a process under the lock's pid. */
export type CodevalancheManagedLocalEngineOwnerLiveness = "alive" | "dead" | "unknown"

/**
 * Whether the executable the lock names is still the binary installed now.
 *
 * `executableIdentity` is written by engine-control as `"<sizeBytes>:<mtimeMs>"`
 * (`ProcessIdentity::capture`, engine-control/src/main.rs), so the same two
 * numbers can be recomputed from the file without asking any process anything.
 */
export type CodevalancheManagedLocalEngineExecutableFingerprint = "match" | "mismatch" | "unknown"

export type CodevalancheManagedLocalEngineLockOwnership =
  | { readonly state: "absent"; readonly reason: "no_lock" }
  | { readonly state: "held"; readonly reason: "endpoint_proved_owner" }
  | {
      readonly state: "reclaimable"
      readonly reason: "owner_pid_gone" | "owner_start_fingerprint_mismatch"
      /**
       * Whether a replacement may be started immediately after the reclaim.
       * False when something is still running under the owner's pid: the lock
       * is provably wrong, but racing a live process for its port is worse than
       * saying so.
       */
      readonly spawnable: boolean
    }
  | {
      readonly state: "undecidable"
      readonly reason: "owner_pid_running_but_endpoint_untrusted" | "owner_liveness_unknown"
    }

/**
 * Does a process still exist under this pid?
 *
 * Signal 0 asks the kernel and sends nothing. `ESRCH` is the only answer that
 * means "gone"; `EPERM` means the pid EXISTS and belongs to someone else, which
 * is the strongest possible reason not to reclaim its lock. Anything else is
 * `unknown`, which reclaims nothing.
 */
export function probeCodevalancheManagedLocalEngineLockOwnerLiveness(
  pid: number,
  kill: (pid: number, signal: 0) => void = (target, signal) => { process.kill(target, signal) },
): CodevalancheManagedLocalEngineOwnerLiveness {
  // A pid that cannot name a process is not evidence of anything. 0 and
  // negatives address process GROUPS on Unix, and this must never signal one.
  if (!Number.isSafeInteger(pid) || pid <= 1) return "unknown"
  if (pid === process.pid) return "alive"
  try {
    kill(pid, 0)
    return "alive"
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === "ESRCH") return "dead"
    if (code === "EPERM") return "alive"
    return "unknown"
  }
}

/**
 * Recomputes the lock owner's executable fingerprint from disk.
 *
 * A missing file is a `mismatch`: the lock names a binary that is not there, so
 * whatever it described cannot be the engine this build would start. Any other
 * stat failure is `unknown` -- an unreadable file is not proof of anything.
 */
export function readCodevalancheManagedLocalEngineExecutableFingerprint(
  lock: Pick<CodevalancheManagedEngineLockRecord, "executable" | "executableIdentity">,
  stat: (filePath: string) => { readonly size: number; readonly mtimeMs: number } = (filePath) => statSync(filePath),
): CodevalancheManagedLocalEngineExecutableFingerprint {
  if (!lock.executable.trim()) return "unknown"
  // "unavailable" is what engine-control writes when it could not stat its own
  // binary. Nothing can be concluded from it in either direction.
  if (lock.executableIdentity === "unavailable") return "unknown"
  let observed: { readonly size: number; readonly mtimeMs: number }
  try {
    observed = stat(lock.executable)
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "mismatch" : "unknown"
  }
  if (!Number.isFinite(observed.size) || !Number.isFinite(observed.mtimeMs)) return "unknown"
  return `${observed.size}:${Math.floor(observed.mtimeMs)}` === lock.executableIdentity ? "match" : "mismatch"
}

/**
 * The verdict, from evidence only. See the table above.
 *
 * `endpointTrusted` is the output of the existing adoption probe
 * (`isCodevalancheManagedLocalEngineEndpointTrusted`): the occupant of the
 * lock's port proved it refuses unauthenticated calls AND that its
 * `/api/health` identity is byte-for-byte the lock's. Nothing beats that, so it
 * is checked first and short-circuits every other signal.
 */
export function decideCodevalancheManagedLocalEngineLockOwnership(input: {
  readonly lock: CodevalancheManagedEngineLockRecord | null
  readonly endpointTrusted: boolean
  readonly liveness: CodevalancheManagedLocalEngineOwnerLiveness
  readonly executableFingerprint: CodevalancheManagedLocalEngineExecutableFingerprint
}): CodevalancheManagedLocalEngineLockOwnership {
  if (!input.lock) return { state: "absent", reason: "no_lock" }
  if (input.endpointTrusted) return { state: "held", reason: "endpoint_proved_owner" }
  if (input.liveness === "dead") {
    return { state: "reclaimable", reason: "owner_pid_gone", spawnable: true }
  }
  // The fingerprint arm never overrules a LIVE pid into a spawn. A stale lock
  // whose binary changed under a still-running process is still a stale lock --
  // it is reclaimed so nothing hands out a dead owner's token -- but starting a
  // second control plane against a port that process may still hold is the one
  // outcome worse than refusing.
  if (input.executableFingerprint === "mismatch") {
    return {
      state: "reclaimable",
      reason: "owner_start_fingerprint_mismatch",
      spawnable: input.liveness !== "alive",
    }
  }
  return {
    state: "undecidable",
    reason: input.liveness === "alive"
      ? "owner_pid_running_but_endpoint_untrusted"
      : "owner_liveness_unknown",
  }
}

/** One sentence a surface can show for each verdict. Never a code on its own. */
export function describeCodevalancheManagedLocalEngineLockOwnership(
  ownership: CodevalancheManagedLocalEngineLockOwnership,
): string {
  switch (ownership.reason) {
    case "no_lock":
      return "No local engine is registered on this profile."
    case "endpoint_proved_owner":
      return "The Codevalanche local engine is running and holds its lock."
    case "owner_pid_gone":
      return "The Codevalanche local engine process is gone; its stale lock was reclaimed."
    case "owner_start_fingerprint_mismatch":
      return "The lock names an engine binary that is no longer installed; its stale lock was reclaimed."
    case "owner_pid_running_but_endpoint_untrusted":
      return "A process still holds the local engine's lock but will not identify itself, so it was left alone."
    case "owner_liveness_unknown":
      return "Whether the local engine process is still running could not be determined, so its lock was left alone."
  }
}
