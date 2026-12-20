import { getEnvironment } from '../config/environment.ts'
import type { ChildProcess } from "node:child_process"
import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import {
  CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE_ENV,
  resolveCodevalancheEngineControlExecutable,
} from "./codevalancheEngineControlPath.ts"

import { rm } from "node:fs/promises"
import { writeFileAtomicDurable, writeScratchFile } from "../../desktop/bridge/durable-file-io.mjs"

import {
  CODEVALANCHE_AUDIT_LOCAL_CHAIN_ENV,
  CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT_ENV,
  CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV,
} from "./codevalancheDesktopSidecarLaunchEnvironment.ts"
import { CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG } from "./codevalancheDesktopLocalAiCatalog.ts"
import {
  listCodevalancheDesktopLocalAiBrowseInstalls,
  projectCodevalancheBrowseInstallAsCatalogModel,
} from "./local-models/server/index.ts"
import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS,
  CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS_ENV,
  CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_ENV,
  CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_ENV,
  resolveCodevalancheDesktopLocalAiRuntimeSettingsPath,
} from "./local-models/codevalancheDesktopLocalAiRuntimeSettings.ts"
import { resolveCodevalancheManagedLlamaServerLaunchIdentity } from "./codevalancheDesktopLlamaServerBinaryResolution.ts"
import {
  CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR_ENV,
  resolveCodevalancheLlamaChatTemplateDirectory,
} from "./codevalancheDesktopLlamaChatTemplateLaunch.ts"
import { resolveCodevalancheManagedLocalEngineLoadContextSize } from "./local-models/server/index.ts"
import { CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV } from "./local-models/codevalancheDesktopManagedLocalEngineLlamaServerLaunch.ts"
import { resolveCodevalancheManagedLocalModelAutotune } from "./local-models/codevalancheDesktopManagedLocalEngineLoadPlan.ts"
import { resolveCodevalancheManagedLlamaServerPort } from "./codevalancheDesktopManagedLlamaServerConfig.ts"
import { resolveCodevalancheDesktopRemoteKillSwitchPath } from "./codevalancheDesktopRemoteKillSwitch.ts"
import { CODEVALANCHE_ENGINE_CONTROL_KILL_SWITCH_PATH_ENV } from "./local-models/index.ts"

import { describeEngineLoadPlanRefusal } from "../ai/engineLoadPlan.ts"
import {
  CODEVALANCHE_MANAGED_ENGINE_SIDECAR_READY_TIMEOUT_MS,
  resolveCodevalancheManagedLocalEnginePaths,
} from "./local-models/codevalancheDesktopManagedLocalEngineConfig.ts"
import {
  buildCodevalancheManagedLocalEngineLoadPlanEnv,
  readCodevalancheManagedLocalEngineLoadPlanSet,
  resolveCodevalancheManagedLocalEngineHardwareFingerprint,
  type CodevalancheManagedEngineHardwareAuthority,
  type CodevalancheManagedEngineHardwareFingerprintResolution,
} from "./local-models/codevalancheDesktopManagedLocalEngineLoadPlan.ts"
import {
  buildCodevalancheManagedLocalEngineStatus,
  getManagedEngineState,
} from "./local-models/codevalancheDesktopManagedLocalEngineState.ts"
import {
  decideCodevalancheManagedLocalEngineLockOwnership,
  probeCodevalancheManagedLocalEngineLockOwnerLiveness,
  readCodevalancheManagedLocalEngineExecutableFingerprint,
  readCodevalancheManagedLocalEngineLock,
  resolveCodevalancheManagedLocalEngineLockPath,
  type CodevalancheManagedLocalEngineLockOwnership,
} from "./local-models/codevalancheDesktopManagedLocalEngineTrust.ts"
import type { CodevalancheManagedEngineStatus } from "./codevalancheDesktopManagedLocalEngineTypes.ts"
import type { CodevalancheDesktopLocalModelContextLimit } from "./codevalancheDesktopHardwareFingerprint.ts"

/**
 * What the child inherits verbatim: the OS surface it needs to run and the
 * addresses of the stores it owns. Deliberately NOT here — and this is the
 * whole point of the split — is anything that tunes a load. Tuning is carried
 * by a versioned `EngineLoadPlan` and DERIVED into the child's environment
 * below, so there is exactly one way to configure the engine and it is a
 * document that can be refused.
 */
const CODEVALANCHE_MANAGED_ENGINE_SIDECAR_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "TEMP",
  "TMP",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "LANG",
  "LC_ALL",
  CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV,
  // Packaged Electron projects the signed Rust hardware authority into the
  // sidecar environment. Without forwarding this path, the managed engine
  // cannot tune GPU placement and may conservatively persist gpuLayers: 0.
  "CODEVALANCHE_DESKTOP_RUST_HARDWARE_EXE",
  "CODEVALANCHE_MANAGED_ENGINE_PORT",
  "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE",
  // The audit chain is install-wide configuration, not tuning: the sidecar's
  // import graph asserts a durable sink under NODE_ENV=production, so a child
  // that does not inherit the parent's sink cannot even finish importing.
  // (0.1.34 shipped exactly that crash.)
  CODEVALANCHE_AUDIT_LOCAL_CHAIN_ENV,
  CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT_ENV,
]

/**
 * The environment the inference child is spawned with.
 *
 * Two sources, and only two: an allowlist of variables inherited verbatim, and
 * the tuning variables DERIVED from a versioned load plan. The plan is read from
 * this process's own environment, so today's behavior is preserved exactly for
 * the default plan — but tuning now travels as a document that can be refused
 * instead of a set of strings that could only be copied.
 *
 * Fail-closed: a plan this engine cannot read or cannot honour throws HERE,
 * before the child is spawned. The alternative is what used to happen — the
 * unreadable value travelled to the child and quietly resolved to something
 * else — and a load nobody chose is worse than a start that refused.
 *
 * `hardware` is the measured machine, when the spawn route resolved one: the
 * plan read derives `gpuBackend`/`gpuLayers` from it FOR THE FIELDS THE
 * ENVIRONMENT LEAVES SILENT, and the derived tuning travels to the child in
 * the same wire format as everything else — so the runtime inside the child
 * reads one plan, never a second hardware channel. Omitted, the read is
 * byte-identical to what it was before the hardware seam existed.
 */
/**
 * Operator overrides remain environment settings; saved preferences are read
 * by the control plane from their existing file at each load/idle tick.
 *
 * Split out of the spawn path so it can be asserted without starting a process.
 * Both knobs are LM Studio-parity settings the user can change in Local Models;
 * the idle TTL always reached engine-control, and `defaultContextTokens` did NOT
 * (LAI-05) — it was persisted, validated and rendered while the control-plane
 * template launched 8,192 for every model. The Rust side reads exactly
 * `CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS`.
 */
export function applyCodevalancheManagedLocalEngineRuntimeKnobEnv(
  childEnv: NodeJS.ProcessEnv,
  sourceEnv: NodeJS.ProcessEnv = getEnvironment(),
): NodeJS.ProcessEnv {
  for (const key of [CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_ENV, CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS_ENV]) {
    const explicit = sourceEnv[key]?.trim()
    if (explicit) childEnv[key] = explicit
    else delete childEnv[key]
  }
  childEnv.CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH = resolveCodevalancheDesktopLocalAiRuntimeSettingsPath(sourceEnv)
  // W6 item 10: engine-control reads the signed kill switch (`localResponseCap`)
  // from the file the sidecar's verified feed keeps; it never verifies feeds itself.
  const killSwitchPath = resolveCodevalancheDesktopRemoteKillSwitchPath(sourceEnv)
  if (killSwitchPath) childEnv[CODEVALANCHE_ENGINE_CONTROL_KILL_SWITCH_PATH_ENV] = killSwitchPath
  else delete childEnv[CODEVALANCHE_ENGINE_CONTROL_KILL_SWITCH_PATH_ENV]
  // H10: the LAST arm of the engine's precedence, and the reason the product's
  // advertised 3600 s was previously applied by nobody — a profile with no
  // saved settings file gave engine-control nothing to arm a ticker with. The
  // number is not invented here: it is the one constant that already declares
  // it, handed down. An explicit override and a saved setting both still win.
  childEnv[CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_ENV] = String(
    CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_SETTINGS_DEFAULTS.idleUnloadSeconds,
  )
  return childEnv
}

/**
 * The variable `codevalanche-engine-control`'s `facade_log.rs` reads for the
 * absolute path of its phase journal. Spelled here once, and pinned against
 * the Rust source by the test, so the two sides cannot drift into a variable
 * nobody reads.
 */
export const CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH_ENV =
  "CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH"

/** Where it lives inside a profile: beside `main.log` and `run-trace.log`. */
export const CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_RELATIVE_PATH = path.join(
  "logs",
  "engine-control-facade.jsonl",
)

/**
 * The diagnostics the control plane cannot compute for itself.
 *
 * The child owns no profile: it is handed the user-data root and every path
 * inside it, exactly the way it is handed its engine-host and llama-server
 * binaries. A journal path is one more of those — and without it the facade
 * writes nothing, which is the state the 2026-09-13 local Codex turn was
 * diagnosed in (it could not be: the run's ten minutes were only visible as
 * the difference between two other logs).
 *
 * An explicit value in the parent's environment is an OPERATOR OVERRIDE and
 * wins; an explicitly EMPTY one is an explicit "off" and removes the variable
 * rather than falling through to the default, because a knob whose off
 * position silently means "on" is not a knob.
 */
export function applyCodevalancheEngineControlDiagnosticsEnv(
  childEnv: NodeJS.ProcessEnv,
  sourceEnv: NodeJS.ProcessEnv = getEnvironment(),
): NodeJS.ProcessEnv {
  const explicit = sourceEnv[CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH_ENV]
  if (explicit !== undefined) {
    if (explicit.trim()) childEnv[CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH_ENV] = explicit.trim()
    else delete childEnv[CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH_ENV]
    return childEnv
  }
  childEnv[CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH_ENV] = path.join(
    resolveCodevalancheManagedLocalEnginePaths(sourceEnv).userDataRoot,
    CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_RELATIVE_PATH,
  )
  return childEnv
}

export function buildCodevalancheManagedLocalEngineSidecarEnv(
  sourceEnv: NodeJS.ProcessEnv = getEnvironment(),
  hardware?: CodevalancheManagedEngineHardwareAuthority,
): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    NODE_ENV: sourceEnv.NODE_ENV ?? "production",
  }
  for (const key of CODEVALANCHE_MANAGED_ENGINE_SIDECAR_ENV_ALLOWLIST) {
    const value = sourceEnv[key]
    if (value !== undefined) env[key] = value
  }
  const plans = readCodevalancheManagedLocalEngineLoadPlanSet(sourceEnv, hardware)
  if (!plans.ok) throw new Error(describeEngineLoadPlanRefusal(plans))
  const tuning = buildCodevalancheManagedLocalEngineLoadPlanEnv(plans.value)
  if (!tuning.ok) throw new Error(describeEngineLoadPlanRefusal(tuning))
  for (const [key, value] of Object.entries(tuning.value)) env[key] = value
  return env as NodeJS.ProcessEnv
}

/**
 * The fingerprint supplier the route delegates to. A named type so tests can
 * drive the route without a process or a probe: the real default is
 * `resolveCodevalancheManagedLocalEngineHardwareFingerprint`, which asks the Rust
 * satellite through its client — the sole hardware authority.
 * `null`/`undefined` from an injected resolver means "the probe yielded
 * nothing", which the route must treat exactly as "no hardware supplied".
 */
export type CodevalancheManagedLocalEngineSidecarFingerprintResolver = (deps: {
  readonly env: NodeJS.ProcessEnv
}) => Promise<CodevalancheManagedEngineHardwareFingerprintResolution | null | undefined>

export type CodevalancheManagedLocalEngineSidecarHardwareDependencies = {
  readonly env?: NodeJS.ProcessEnv
  readonly resolveFingerprint?: CodevalancheManagedLocalEngineSidecarFingerprintResolver
  /** Where a default-path probe failure is RECORDED (never thrown). Defaults to stderr. */
  readonly recordHardwareUnavailable?: (detail: string) => void
}

/**
 * Owner directive step 6, the product half: the spawn route ASKS the machine
 * what it is, so the load plan can consult measured hardware. The probe is
 * ADVISORY: Rust is the only hardware authority (the former admission-authority
 * selector env accepted exactly the `rust` spelling or refused, so it selected
 * nothing; retired 2026-08-18, named in the census registry), so there is no
 * "explicitly stated" fail-closed arm left — a probe that throws or yields
 * nothing means "no hardware supplied". The spawn proceeds with the exact plan
 * the environment states alone, and the failure is recorded, out loud, never
 * thrown. No other implementation exists to recover into (the no-silent-
 * fallback law is unchanged: nothing here substitutes a different probe).
 */
export async function resolveCodevalancheManagedLocalEngineSidecarHardware(
  deps: CodevalancheManagedLocalEngineSidecarHardwareDependencies = {},
): Promise<CodevalancheManagedEngineHardwareAuthority | undefined> {
  const env = deps.env ?? getEnvironment()
  const resolveFingerprint = deps.resolveFingerprint ?? resolveCodevalancheManagedLocalEngineHardwareFingerprint
  const record = deps.recordHardwareUnavailable ?? recordCodevalancheManagedLocalEngineSidecarHardwareUnavailable
  try {
    const resolution = await resolveFingerprint({ env })
    if (!resolution || resolution.fingerprintDocument === undefined || resolution.fingerprintDocument === null) {
      record('the "rust" hardware authority produced no fingerprint document')
      return undefined
    }
    return { fingerprintDocument: resolution.fingerprintDocument }
  } catch (error) {
    record(error instanceof Error ? error.message : String(error))
    return undefined
  }
}

function recordCodevalancheManagedLocalEngineSidecarHardwareUnavailable(detail: string): void {
  process.stderr.write(
    `[codevalanche-local-engine] hardware fingerprint unavailable; spawning with the plan the environment states alone: ${detail}\n`,
  )
}

/**
 * THE CONTROL PLANE (WO-RUST-LOCAL-ENGINE-R1; selector retired 2026-08-18).
 *
 * Rust is the only control plane. The one process that serves the managed
 * engine's loopback contract is `rust-engine-control` in
 * desktop/native/rust/engine-host/codevalanche-engine-control. The former
 * control-plane selector env accepted exactly that one spelling or refused the
 * start, so it selected nothing; the owner's post-Rust-migration decision
 * (delete the seam, ship Rust as-is) removed it — its name lives on only in
 * the census registry. The Node rollback died earlier (phase 6, 2026-08-16):
 * it duplicated start/stop and made a future Node-free desktop impossible.
 */
export const CODEVALANCHE_MANAGED_ENGINE_CONTROL_PLANE = "rust-engine-control" as const

/**
 * Is the sidecar child still alive?
 *
 * NOT `exitCode === null`, and not `.killed`. `exitCode` is null in two
 * different situations - the child is running, and the child was terminated by
 * a SIGNAL - and on Unix the ordinary shutdown path is a signal, so a sidecar
 * that is already gone answers "null" forever. `.killed` is worse: it only
 * records that a signal was successfully DELIVERED, so a child that ignored
 * SIGTERM reads as killed while it is still holding the port.
 */
export function isCodevalancheManagedLocalEngineSidecarRunning(
  child: Pick<ChildProcess, "exitCode" | "signalCode"> | null | undefined,
): boolean {
  if (!child) return false
  return child.exitCode === null && child.signalCode === null
}

/**
 * Off Windows the sidecar is spawned as its own process-group leader so the
 * group can be signalled. On Windows the Rust control plane holds the tree in
 * a job object and a detached child would only lose the console handle.
 */
export function resolveCodevalancheManagedLocalEngineSidecarDetached(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform !== "win32"
}

/**
 * Terminates the sidecar TREE, not the direct child. engine-control spawns
 * codevalanche-engine-host, which spawns llama-server; a bare child.kill()
 * left both alive on Unix, holding the model file and port 11540.
 *
 * Returns whether the group was reached, so the caller still runs its direct
 * kill when it was not. ESRCH means the group is already gone, which is
 * success, not failure.
 */
export function terminateCodevalancheManagedLocalEngineSidecarTree(input: {
  readonly pid: number
  readonly platform?: NodeJS.Platform
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void
}): boolean {
  const platform = input.platform ?? process.platform
  if (!resolveCodevalancheManagedLocalEngineSidecarDetached(platform)) return false
  // Negating 0 is still 0, which signals THIS process group - Codevalanche
  // itself. A pid that cannot name a group is refused, never guessed.
  if (!Number.isSafeInteger(input.pid) || input.pid <= 1) return false
  const kill = input.kill ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal) })
  try {
    kill(-input.pid, "SIGTERM")
    return true
  } catch (error) {
    return (error as { code?: unknown })?.code === "ESRCH"
  }
}

export type CodevalancheManagedLocalEngineLockReclamation = {
  readonly ownership: CodevalancheManagedLocalEngineLockOwnership
  /** Whether the stale lock file was actually removed by this call. */
  readonly reclaimed: boolean
  /** Whether a replacement control plane may be started now. */
  readonly spawnable: boolean
  /** Only set when the removal itself failed; the verdict still stands. */
  readonly removalError: string | null
  /**
   * W3-F6: the generation the replacement will start at, left behind for it.
   *
   * Null when there was no readable generation to carry (no lock, or a lock
   * whose generation could not be read) — the control plane then starts at 1,
   * exactly as it did before.
   */
  readonly nextGeneration: number | null
}

/**
 * What a reclaimed engine.lock is REPLACED with — W3-F6.
 *
 * Measured on the wave-3 acceptance binary: `recover_runtime` reclaimed a
 * stale lock and the replacement wrote a fresh lock with a new pid and
 * `generation: 1`, on 3/3 recoveries, because the reclaim DELETED the lock and
 * engine-control derives its generation from the previous lock's (
 * `next_generation`, main.rs). A consumer watching `generation` to notice an
 * engine swap therefore saw the same number across a crash and a replacement.
 *
 * The marker carries the previous generation and NOTHING ELSE that could be
 * mistaken for a grant: `readCodevalancheManagedLocalEngineLock` requires pid,
 * port, token, startedAt, engineName, script, processStartedAtMs, executable
 * and executableIdentity, every one of which is absent here, so this record
 * reads as "no lock" to every product consumer — the same answer deletion gave
 * — while the native writer still reads the one field it needs to advance.
 *
 * The native control plane remains the sole writer of a real lock: this is a
 * tombstone, never a lock.
 */
export function buildCodevalancheManagedLocalEngineLockReclaimMarker(input: {
  readonly previousGeneration: number | null
  readonly reason: string
  readonly reclaimedAt: string
}): string {
  return `${JSON.stringify({
    reclaimed: true,
    reason: input.reason,
    reclaimedAt: input.reclaimedAt,
    ...(input.previousGeneration === null ? {} : { generation: input.previousGeneration }),
  }, null, 2)}
`
}

export type CodevalancheManagedLocalEngineLockReclamationDependencies = {
  readonly isEndpointTrusted?: () => Promise<boolean>
  readonly readLock?: typeof readCodevalancheManagedLocalEngineLock
  readonly probeLiveness?: typeof probeCodevalancheManagedLocalEngineLockOwnerLiveness
  readonly readExecutableFingerprint?: typeof readCodevalancheManagedLocalEngineExecutableFingerprint
  readonly removeLock?: (lockPath: string) => Promise<void>
  /**
   * W3-F6: replaces the reclaimed lock with the generation marker. Injectable
   * so a test can observe exactly what is left on disk without a filesystem.
   */
  readonly writeReclaimMarker?: (lockPath: string, contents: string) => Promise<void>
  readonly now?: () => Date
  readonly lockPath?: string
}

/**
 * ENGINE-CONTROL CRASH RECOVERY, THE PART THAT WAS MISSING (Case 4b).
 *
 * Gathers the three independent signals the ownership verdict needs -- can the
 * occupant of the lock's port prove it IS the lock's owner, does a process still
 * exist under the owner's pid, and is the owner's binary still the one installed
 * -- and, only when the verdict says the owner is provably gone, removes the
 * lock so nothing keeps handing out a dead process's token.
 *
 * Never throws. A reclaim that cannot happen is a fact the caller reports, not a
 * failure that replaces the caller's own.
 *
 * On the generation ladder: engine-control derives its generation from the
 * previous lock, so removing one restarts it at 1. That is safe and deliberate.
 * Generation is a staleness marker, not a replay counter (engine-control says so
 * itself), and adoption is gated on the whole identity tuple -- pid,
 * processStartedAtMs, executable, executableIdentity -- every member of which
 * differs for a new process. A reclaimed lock cannot be replayed against its
 * replacement.
 */
export async function reclaimCodevalancheManagedLocalEngineStaleLock(
  deps: CodevalancheManagedLocalEngineLockReclamationDependencies = {},
): Promise<CodevalancheManagedLocalEngineLockReclamation> {
  const readLock = deps.readLock ?? readCodevalancheManagedLocalEngineLock
  const probeLiveness = deps.probeLiveness ?? probeCodevalancheManagedLocalEngineLockOwnerLiveness
  const readFingerprint = deps.readExecutableFingerprint ?? readCodevalancheManagedLocalEngineExecutableFingerprint
  const removeLock = deps.removeLock ?? (async (lockPath: string) => { await rm(lockPath, { force: true }) })

  const lock = await readLock().catch(() => null)
  // The endpoint probe is only asked when there is a lock to ask ABOUT: without
  // one there is no port and no identity to compare, and a probe would be a
  // second, weaker source of the same "absent" answer.
  const endpointTrusted = lock ? await runEndpointTrustProbe(deps.isEndpointTrusted) : false
  const ownership = decideCodevalancheManagedLocalEngineLockOwnership({
    lock,
    endpointTrusted,
    liveness: lock ? probeLiveness(lock.pid) : "unknown",
    executableFingerprint: lock ? readFingerprint(lock) : "unknown",
  })

  if (ownership.state !== "reclaimable") {
    return {
      ownership,
      reclaimed: false,
      spawnable: ownership.state === "absent",
      removalError: null,
      nextGeneration: null,
    }
  }
  const lockPath = deps.lockPath ?? resolveCodevalancheManagedLocalEngineLockPath()
  // W3-F6: the previous generation is the ONE thing worth carrying across the
  // swap, and it has to be read before the lock stops existing.
  const previousGeneration = Number.isSafeInteger(lock?.generation) && (lock?.generation ?? 0) > 0
    ? lock!.generation
    : null
  const nextGeneration = previousGeneration === null ? null : previousGeneration + 1
  const writeMarker = deps.writeReclaimMarker
    ?? ((target: string, contents: string) => writeFileAtomicDurable(target, contents))
  try {
    if (previousGeneration === null) {
      // Nothing to carry: deletion is still the honest outcome, and the
      // replacement starts at 1 exactly as it always did.
      await removeLock(lockPath)
    } else {
      await writeMarker(lockPath, buildCodevalancheManagedLocalEngineLockReclaimMarker({
        previousGeneration,
        reason: ownership.reason,
        reclaimedAt: (deps.now ?? (() => new Date()))().toISOString(),
      }))
    }
    return { ownership, reclaimed: true, spawnable: ownership.spawnable, removalError: null, nextGeneration }
  } catch (error) {
    return {
      ownership,
      reclaimed: false,
      // A lock that could not be replaced is still a lock a new control plane
      // will overwrite on start, so the spawn decision is unchanged.
      spawnable: ownership.spawnable,
      removalError: error instanceof Error ? error.message : String(error),
      nextGeneration: null,
    }
  }
}

async function runEndpointTrustProbe(probe: (() => Promise<boolean>) | undefined): Promise<boolean> {
  if (!probe) return false
  try {
    return await probe()
  } catch {
    return false
  }
}

export async function maybeStartCodevalancheManagedLocalEngineSidecar(
  isEndpointTrusted: () => Promise<boolean>,
): Promise<CodevalancheManagedEngineStatus> {
  const state = getManagedEngineState()
  // A worker or a restarted client may not own the ChildProcess object.
  // The authenticated lock/health identity is what permits reuse, not that
  // process-local handle. Check it before preparing hardware or another spawn.
  if (await isEndpointTrusted()) {
    state.externalServerAvailable = true
    return buildCodevalancheManagedLocalEngineStatus(null)
  }
  // Case 4b: engine-control was killed by pid and engine.lock kept naming the
  // dead process. Reclaim it BEFORE the spawn, so the window between a crash
  // and a replacement never has a lock handing out a dead owner's token.
  const reclamation = await reclaimCodevalancheManagedLocalEngineStaleLock({ isEndpointTrusted })
  if (reclamation.reclaimed) {
    process.stderr.write(
      `[codevalanche-engine-control] reclaimed a stale engine.lock (${reclamation.ownership.reason}) before starting a replacement\n`,
    )
  }
  return startCodevalancheManagedRustEngineControl(isEndpointTrusted)
}

export {
  CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE_ENV,
  codevalancheEngineControlBinaryName,
  resolveCodevalancheEngineControlExecutable,
} from "./codevalancheEngineControlPath.ts"
export const CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_PATH_ENV = "CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_PATH"
/** Owner of the autotune table format; engine-control reads it via scripts/contracts/generate-wire-constants.mjs. */
export const CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_FORMAT = "codevalanche-engine-control-autotune/v1"

export type CodevalancheEngineControlAutotuneEntry = {
  readonly tag: string
  readonly contextSize: number
  readonly batchSize: number
  readonly gpuLayers: number
  readonly memoryBudgetBytes: number
  /**
   * Why the window is not larger, carried so the picker can say it. A table
   * written before this field existed simply omits it, and the picker then
   * shows the number with no reason beside it — the state it was in until
   * 2026-09-05.
   */
  readonly contextLimitedBy?: CodevalancheDesktopLocalModelContextLimit
}

/**
 * The per-model AUTOTUNE TABLE the Rust control plane merges into its launch
 * plans (WO-RUST-LOCAL-ENGINE-R1, slice R1-C6).
 *
 * The tuning ALGORITHM stays in exactly one place — the same
 * `resolveCodevalancheManagedLocalModelAutotune` the TypeScript launcher consults,
 * measuring THIS machine's RAM/VRAM through the already-selected hardware
 * authority. This seam only projects its OUTPUT: a model whose receipt carries
 * no plan (unverified hardware, refused admission) is OMITTED, never invented
 * — the control plane then launches that model with the template's policy
 * "auto" defaults, which the engine host derives from hardware itself.
 */
async function buildCodevalancheEngineControlAutotuneTable(
  sourceEnv: NodeJS.ProcessEnv = getEnvironment(),
): Promise<{ readonly format: typeof CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_FORMAT; readonly entries: readonly CodevalancheEngineControlAutotuneEntry[] }> {
  const entries: CodevalancheEngineControlAutotuneEntry[] = []
  // Catalog models plus discovery installs (LM Studio parity, 20260829): both
  // launch through the same control-plane plans, so both get the same
  // measured tuning. The ONE algorithm stays in
  // resolveCodevalancheManagedLocalModelAutotune for every source.
  const tunables = [
    ...CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG,
    ...listCodevalancheDesktopLocalAiBrowseInstalls().map(projectCodevalancheBrowseInstallAsCatalogModel),
  ]
  const seenTags = new Set<string>()
  for (const model of tunables) {
    if (!model.gguf || !model.downloadable || model.cloudOnly) continue
    if (seenTags.has(model.tag)) continue
    seenTags.add(model.tag)
    const resolution = await resolveCodevalancheManagedLocalModelAutotune({
      modelLabel: model.label,
      modelSizeBytes: model.gguf.sizeBytes,
      // The model's OWN ceiling, not a number this process already clamped.
      //
      // `resolveCodevalancheManagedLocalEngineLoadContextSize` used to end in
      // `Math.min(32_768, …)`, so the ceiling handed to the planner here was at
      // most 32,768 for every model — and 8,192 for any model whose `agent`
      // block the admission gate had stripped. A planner cannot exceed a
      // ceiling, so this line decided the answer before a byte of memory was
      // measured: the "8,192 for every model" the Round 9 report recorded. It
      // now hands the declared window the catalog reads from the GGUF header,
      // and memory is the only thing left that can reduce it.
      contextCeiling: resolveCodevalancheManagedLocalEngineLoadContextSize(model.tag, null),
      gpuLayerCount: model.gguf.gpuLayerCount ?? null,
      // What a context token actually costs THIS model. Without it the planner
      // charges a flat 1 MiB, which overstates these three headers by 5x, 4x
      // and 51x; a browse install with no recorded header keeps that reserve
      // and the receipt says so.
      kvFacts: model.gguf.kvHeader ?? null,
      env: sourceEnv,
    })
    const plan = resolution.receipt.plan
    if (!plan) continue
    entries.push({
      tag: model.tag,
      contextSize: plan.contextSize,
      batchSize: plan.batchSize,
      gpuLayers: plan.gpuLayers,
      memoryBudgetBytes: plan.memoryBudgetBytes,
      ...(resolution.receipt.contextLimitedBy
        ? { contextLimitedBy: resolution.receipt.contextLimitedBy }
        : {}),
    })
  }
  entries.sort((left, right) => left.tag.localeCompare(right.tag))
  return { format: CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_FORMAT, entries }
}


/**
 * The context the measured autotune table says `modelTag` loads with, or null.
 *
 * The table is what the control plane's planner reads first
 * (`resolve_context_plan`, engine-control), so it is the closest thing to the
 * engine's own answer that can be read without asking the engine. Measured on
 * 0.2.6485, 2026-09-04: the engine advertised 16K for Gemma 4 through
 * /v1/models while the picker said "8K effective" and the Claude Code
 * pre-check refused the run at 8K -- both read the launcher's template
 * default instead of the table. Best-effort and synchronous: a missing or
 * unreadable table answers null and the caller keeps its old path.
 */
export function readCodevalancheEngineControlAutotuneContextSize(
  modelTag: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
): number | null {
  return readCodevalancheEngineControlAutotuneEntry(modelTag, env)?.contextSize ?? null
}

/**
 * The whole measured entry for `modelTag`, or null.
 *
 * The picker needs two things from it, not one: the window, and WHY it is not
 * larger. Until 2026-09-05 the table carried only the number, so "8K effective
 * on this PC" was the complete answer a user got for a model whose weights hold
 * 262K -- true, and useless for deciding what to do about it.
 */
function readCodevalancheEngineControlAutotuneEntry(
  modelTag: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheEngineControlAutotuneEntry | null {
  const tag = modelTag.trim()
  if (!tag) return null
  try {
    const autotunePath = path.join(
      resolveCodevalancheManagedLocalEnginePaths(env).engineRoot,
      "engine-control-autotune.json",
    )
    if (!existsSync(/*turbopackIgnore: true*/ autotunePath)) return null
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ autotunePath, "utf8")) as {
      format?: unknown
      entries?: ReadonlyArray<Record<string, unknown>>
    }
    if (parsed?.format !== CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_FORMAT || !Array.isArray(parsed.entries)) return null
    const entry = parsed.entries.find((candidate) => candidate?.tag === tag)
    if (!entry) return null
    const positive = (value: unknown): number | null =>
      Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null
    const contextSize = positive(entry.contextSize)
    const batchSize = positive(entry.batchSize)
    const memoryBudgetBytes = positive(entry.memoryBudgetBytes)
    const gpuLayers = Number.isSafeInteger(entry.gpuLayers) && (entry.gpuLayers as number) >= 0
      ? entry.gpuLayers as number
      : null
    if (contextSize === null || batchSize === null || memoryBudgetBytes === null || gpuLayers === null) {
      return null
    }
    // A table written before the reason existed omits it. Absent is answered as
    // absent; an unrecognised spelling is answered as absent too, never guessed.
    const limit = CODEVALANCHE_LOCAL_MODEL_CONTEXT_LIMITS.find((candidate) => candidate === entry.contextLimitedBy)
    return {
      tag,
      contextSize,
      batchSize,
      gpuLayers,
      memoryBudgetBytes,
      ...(limit ? { contextLimitedBy: limit } : {}),
    }
  } catch {
    return null
  }
}

/** The reasons a planned window can be short of the weights' own ceiling. */
const CODEVALANCHE_LOCAL_MODEL_CONTEXT_LIMITS = [
  "model_ceiling",
  "memory_budget",
  "uncapped_safety_bound",
  "header_silent_flat_reserve",
] as const satisfies readonly CodevalancheDesktopLocalModelContextLimit[]

/** Same resolution shape for the engine host the control plane supervises. */
function resolveCodevalancheEngineControlHostExecutable(env: NodeJS.ProcessEnv = getEnvironment()): string | null {
  const explicit = env.CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE?.trim()
  if (explicit && existsSync(explicit)) return explicit
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const binaryName = process.platform === "win32" ? "codevalanche-engine-host.exe" : "codevalanche-engine-host"
  const candidates = [
    resourcesPath ? path.join(resourcesPath, "runtime", "engine-host", binaryName) : null,
    path.join(/*turbopackIgnore: true*/ process.cwd(), "desktop", "native", "rust", "engine-host", "target", "release", binaryName),
    path.join(/*turbopackIgnore: true*/ process.cwd(), "desktop", "native", "rust", "engine-host", "target", "debug", binaryName),
  ].filter((candidate): candidate is string => Boolean(candidate))
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/**
 * Starts the SELECTED Rust control plane. Its lock write + the trust probe's
 * adoption are the readiness signal — the exact protocol the conformance
 * grader proves (`tests/codevalanche-rust-engine-control-conformance.test.mts`).
 * Failure THROWS with the child's stderr tail; a selected authority never
 * falls back to the Node sidecar.
 */
async function startCodevalancheManagedRustEngineControl(
  isEndpointTrusted: () => Promise<boolean>,
): Promise<CodevalancheManagedEngineStatus> {
  const state = getManagedEngineState()
  const resolved = resolveCodevalancheEngineControlExecutable()
  if (!resolved.executable) {
    throw new Error(
      "The Rust engine control plane was selected but its executable is not present. Searched:\n"
        + resolved.searched.map((candidate) => `  - ${candidate}`).join("\n")
        + `\nBuild it with \`cargo build --release -p codevalanche-engine-control\` in `
        + `desktop/native/rust/engine-host, or set ${CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE_ENV}.`,
    )
  }

  // The child's env: the SAME allowlist discipline as the Node sidecar, plus
  // the explicit, parent-computed paths the control plane's runtime
  // supervision needs. Computed HERE so the child never guesses a binary.
  const hardware = await resolveCodevalancheManagedLocalEngineSidecarHardware()
  const childEnv = buildCodevalancheManagedLocalEngineSidecarEnv(getEnvironment(), hardware)
  const hostExecutable = resolveCodevalancheEngineControlHostExecutable()
  if (hostExecutable) childEnv.CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE = hostExecutable
  try {
    const runtimeIdentity = resolveCodevalancheManagedLlamaServerLaunchIdentity({
      env: getEnvironment(),
      ...((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
        ? { resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath }
        : {}),
    })
    childEnv[CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV] = runtimeIdentity.executablePath
    if (runtimeIdentity.runtimePackActivationPath) {
      childEnv.CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH = runtimeIdentity.runtimePackActivationPath
    }
  } catch {
    // Absent llama-server stays absent: the control plane refuses a llama
    // start typed at runtime-start time, which is the honest surface for it.
  }
  // R16 / H-L10B-08: where the shipped, pinned chat templates live. Absent, a
  // start of weights bound to a template is refused typed by the control plane.
  const chatTemplateDirectory = resolveCodevalancheLlamaChatTemplateDirectory({
    env: getEnvironment(),
    ...((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
      ? { resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath }
      : {}),
    repositoryRoot: process.cwd(),
  })
  if (chatTemplateDirectory) childEnv[CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR_ENV] = chatTemplateDirectory
  childEnv.CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT = String(resolveCodevalancheManagedLlamaServerPort())
  applyCodevalancheManagedLocalEngineRuntimeKnobEnv(childEnv, getEnvironment())
  applyCodevalancheEngineControlDiagnosticsEnv(childEnv, getEnvironment())

  // R1-C6: the autotune table, measured on THIS machine by the same function
  // the TypeScript launcher consults, projected for the control plane's plans.
  // Advisory on failure — the control launches with the template's "auto"
  // defaults — but recorded out loud, never silently absent.
  try {
    const autotune = await buildCodevalancheEngineControlAutotuneTable(getEnvironment())
    const autotunePath = path.join(
      resolveCodevalancheManagedLocalEnginePaths().engineRoot,
      "engine-control-autotune.json",
    )
    await writeScratchFile(autotunePath, `${JSON.stringify(autotune, null, 2)}\n`, "utf8")
    childEnv[CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_PATH_ENV] = autotunePath
  } catch (error) {
    process.stderr.write(
      `[codevalanche-engine-control] autotune table unavailable; launching with template defaults: `
        + `${error instanceof Error ? error.message : String(error)}\n`,
    )
  }

  const child = spawnCodevalancheBackgroundProcess(resolved.executable, [], {
    cwd: process.cwd(),
    // Off Windows the child leads its own process group so shutdown can reach
    // engine-host and llama-server, not only this one pid.
    detached: resolveCodevalancheManagedLocalEngineSidecarDetached(),
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  })
  state.sidecar = child
  const stderrTail: string[] = []
  let exitDescription: string | null = null
  child.once("error", (error) => {
    exitDescription = `could not start: ${error.message}`
    if (state.sidecar === child) {
      state.sidecar = null
      state.externalServerAvailable = false
    }
  })
  child.once("exit", (code, signal) => {
    exitDescription = `exited with ${signal ? `signal ${signal}` : `code ${code}`}`
    if (state.sidecar === child) state.sidecar = null
    state.externalServerAvailable = false
  })
  child.stdout.on("data", () => {})
  child.stderr.on("data", (chunk) => {
    recordCodevalancheManagedLocalEngineSidecarStderrTail(stderrTail, String(chunk))
  })

  const ready = await waitForCodevalancheManagedLocalEngineSidecarReady(
    isEndpointTrusted,
    () => exitDescription !== null,
  )
  if (!ready) {
    stopCodevalancheManagedLocalEngineSidecarProcess(child)
    state.sidecar = null
    const detail = stderrTail.length > 0 ? ` Last error output: ${stderrTail.join(" | ").slice(0, 600)}` : ""
    throw new Error(
      exitDescription
        ? `The Rust engine control plane crashed on start (${exitDescription}).${detail}`
        : `The Rust engine control plane did not become ready.${detail}`,
    )
  }
  state.externalServerAvailable = true
  return buildCodevalancheManagedLocalEngineStatus(null)
}

async function waitForCodevalancheManagedLocalEngineSidecarReady(
  isEndpointTrusted: () => Promise<boolean>,
  hasChildExited: () => boolean = () => false,
): Promise<boolean> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < CODEVALANCHE_MANAGED_ENGINE_SIDECAR_READY_TIMEOUT_MS) {
    if (await isEndpointTrusted()) return true
    // A child that already died can never become ready; waiting out the full
    // timeout only delays the failure message the caller is about to build.
    // The trust probe above still ran once, so a trusted occupant that made
    // the child lose the bind race is adopted before this bails.
    if (hasChildExited()) return false
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

const CODEVALANCHE_MANAGED_ENGINE_SIDECAR_STDERR_TAIL_LINES = 6

function recordCodevalancheManagedLocalEngineSidecarStderrTail(tail: string[], chunk: string): void {
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    tail.push(trimmed)
    if (tail.length > CODEVALANCHE_MANAGED_ENGINE_SIDECAR_STDERR_TAIL_LINES) tail.shift()
  }
}

/**
 * The one teardown: the process GROUP first (off Windows), then the direct
 * child as the fallback the group kill could not cover.
 */
export function stopCodevalancheManagedLocalEngineSidecarProcess(child: ChildProcess): void {
  const pid = typeof child.pid === "number" ? child.pid : 0
  const groupReached = pid > 0 && terminateCodevalancheManagedLocalEngineSidecarTree({ pid })
  if (groupReached) return
  try {
    child.kill("SIGTERM")
  } catch {
    // Already gone; the exit listener owns the state transition.
  }
}
